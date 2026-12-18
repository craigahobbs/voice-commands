// Voice commands for a web page - everything runs in the page (a worker); no audio leaves the computer.
//
//   const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'minChoice': 0.6});
//   voice.addEventListener('choice', ({detail}) => run(detail.id));
//   button.onclick = () => voice.start();
//
// Events (detail):
//   state - {state: 'loading' | 'listening' | 'off', message, microphone, deviceId} (the microphone's name and ID when
//     listening)
//   progress - {loaded, total} (model download bytes)
//   level - {level, noise, speaking} (dBFS - the level and the noise floor, about ten a second)
//   speech - {} (speech started)
//   choices - {choices: [{id, probability}], none, rows, seconds, ms} - every utterance's table
//   choice - {id, values, source, probability, choices, none, ms} - the command to act on: the top choice, when its
//     probability is at least minChoice (source "audio"), or else the command the transcript matches (source "text",
//     with the text, if textMatch). values are its slot values ({amount: 50}, or {}).
//   transcript - {text, match, filler, echo, ms} - what the model heard, the command it matches ({id, exact} or null),
//     whether it's only a filler sound ("hmm"), and the page's own words taken out of it (null if none - see speaking).
//     A short utterance's audio choice (under 1.5 s) comes after its transcript, and not at all if the transcript is a
//     filler sound - short commands ("thanks") score well on "hmm".
//   error - {message} - including a microphone that disconnects (listening stops) or stops sending audio
//   question - {id, open, answer} - a question opened, or closed (with its answer's ID, or null)
//   answer - {id, values, source, question} - the answer to the open question (instead of a choice event)
//
// Questions: ask(question, {after}) while saying it - its answers (the question's commands in the match model) are
// active, with the other commands, until an answer is chosen (the promise resolves to it), another command is (null -
// and its choice event follows), the timeout passes after the after promise settles (null), or listening stops (null).
// answer(id) answers from a button.
//
// speaking(text, finished) - the page is saying text until the finished promise settles. With bargeIn (the default),
// the user can talk over it - a command or answer acts at once (stop speaking on its event). The microphone hears the
// page too, even with echo cancellation, so an utterance that overlaps its speech waits for its transcript, which has
// the page's words taken out, and acts only on an exact match of the rest: "shall I send it - yes" is "yes", and the
// page's own "send it" is nothing. Without bargeIn, the microphone is ignored while the page speaks.
//
// echoCancellation (the default) asks the browser to take the page's speech out of the microphone's audio. Headless
// Chrome garbles speech that overlaps the page's (its echo suppressor) - turn it off with headphones, or to compare.
//
// The deviceId property chooses the microphone (VoiceCommands.microphones() lists them) - set it, then start().
// Utterances shorter than this (seconds) wait for the transcript before acting
const SHORT_SPEECH = 1.5;


export class VoiceCommands extends EventTarget {
    constructor({
        commandsUrl,
        minChoice = 0.6,
        boost = 100,
        textMatch = true,
        bargeIn = true,
        echoCancellation = true,
        deviceId = null,
        modelUrl = new URL('../model/moonshine-tiny-int8.safetensors', import.meta.url).href,
        vocabUrl = new URL('../model/moonshine-tiny.json', import.meta.url).href
    }) {
        super();
        this.options = {'commandsUrl': new URL(commandsUrl, document.baseURI).href, modelUrl, vocabUrl, boost};
        this.minChoice = minChoice;
        this.textMatch = textMatch;
        this.bargeIn = bargeIn;
        this.echoCancellation = echoCancellation;
        this.deviceId = deviceId;
        this.acted = false;
        this.pending = null;
        this.question = null;
        this.parents = new Map();
        this.speech = null;
        this.worker = null;
        this.loading = null;
        this.audio = null;
        this.context = null;
        this.listening = false;
    }


    emit(type, detail = {}) {
        this.dispatchEvent(new CustomEvent(type, {detail}));
    }


    // The microphones - [{deviceId, label}] (the labels are empty until the page has microphone permission)
    static async microphones() {
        if (navigator.mediaDevices === undefined) {
            return [];
        }
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.filter((device) => device.kind === 'audioinput').map(({deviceId, label}) => ({deviceId, label}));
    }


    // Load the model (start() loads it, too)
    load() {
        if (this.loading === null) {
            this.worker = new Worker(new URL('worker.js', import.meta.url), {'type': 'module'});
            this.loading = new Promise((resolve, reject) => {
                this.worker.onmessage = ({data}) => {
                    if (data.type === 'loaded') {
                        this.parents = new Map(data.commands.map(({id, parent}) => [id, parent]));
                        resolve(data);
                    } else if (data.type === 'error' && !this.listening) {
                        reject(new Error(data.message));
                    }
                    this.onWorkerMessage(data);
                };
            });
            this.emit('state', {'state': 'loading', 'message': 'Loading the speech model'});
            this.worker.postMessage({'type': 'load', ...this.options});
            this.postContext();
        }
        return this.loading;
    }


    // Start listening - call from a user gesture (a click), for the microphone and audio permissions
    async start() {
        if (this.listening) {
            return;
        }
        try {
            // The browser has the microphone only for secure pages
            if (navigator.mediaDevices === undefined) {
                throw new Error(`The microphone needs a secure page - HTTPS, or localhost on this computer (not ${location.host})`);
            }

            // No automatic gain or noise suppression - the model normalizes levels itself, automatic gain confuses the
            // voice detector, and noise suppression can clip short words
            const audio = {'channelCount': 1, 'echoCancellation': this.echoCancellation, 'noiseSuppression': false, 'autoGainControl': false};
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({'audio': this.deviceId === null ? audio : {...audio, 'deviceId': {'exact': this.deviceId}}});
            } catch (error) {
                // The chosen microphone is gone - use the default
                if (this.deviceId === null || (error.name !== 'OverconstrainedError' && error.name !== 'NotFoundError')) {
                    throw error;
                }
                this.deviceId = null;
                stream = await navigator.mediaDevices.getUserMedia({audio});
            }
            const context = new AudioContext();
            this.audio = {stream, context};

            // A microphone can go away - a phone or headset disconnects, or the system takes it - so say so
            const [track] = stream.getAudioTracks();
            const microphone = track.label || 'the microphone';
            const current = () => this.audio?.stream === stream;
            track.addEventListener('ended', () => {
                if (current()) {
                    this.stop();
                    this.emit('error', {'message': `${microphone} disconnected - choose a microphone and turn voice on again`});
                }
            });
            track.addEventListener('mute', () => {
                if (current()) {
                    this.emit('error', {'message': `${microphone} stopped sending audio`});
                }
            });
            track.addEventListener('unmute', () => {
                if (current() && this.listening) {
                    this.emit('state', {'state': 'listening', 'message': `Listening to ${microphone}`, microphone, 'deviceId': track.getSettings().deviceId});
                }
            });
            context.addEventListener('statechange', () => {
                if (current() && context.state !== 'running' && context.state !== 'closed') {
                    context.resume();
                }
            });
            const loaded = await this.load();
            await context.audioWorklet.addModule(new URL('capture.js', import.meta.url));
            if (this.audio?.context !== context) {
                return;
            }
            const source = context.createMediaStreamSource(stream);
            const node = new AudioWorkletNode(context, 'voice-capture');
            const channel = new MessageChannel();
            this.worker.postMessage({'type': 'start', 'port': channel.port2, 'sampleRate': context.sampleRate}, [channel.port2]);
            node.port.postMessage(channel.port1, [channel.port1]);
            const mute = context.createGain();
            mute.gain.value = 0;
            source.connect(node).connect(mute).connect(context.destination);

            // Keep the nodes referenced - browsers can garbage-collect an unreferenced microphone source, which stops the audio
            Object.assign(this.audio, {source, node, mute, channel});
            this.listening = true;
            this.emit('state', {
                'state': 'listening',
                'message': `Listening to ${microphone} (model ${(loaded.bytes / 1e6).toFixed(0)} MB, ready in ${(loaded.ms / 1000).toFixed(1)} s)`,
                microphone,
                'deviceId': track.getSettings().deviceId
            });
        } catch (error) {
            this.stop();
            this.emit('error', {'message': error.message});
        }
    }


    // Stop listening
    stop() {
        this.closeQuestion(null);
        if (this.audio !== null) {
            for (const track of this.audio.stream.getTracks()) {
                track.stop();
            }
            this.audio.context.close();
            this.audio = null;
        }
        this.worker?.postMessage({'type': 'stop'});
        this.listening = false;
        this.emit('state', {'state': 'off', 'message': 'Off'});
    }


    // The page is saying text until the finished promise settles (and a moment after, for the room's echo) - see above
    async speaking(text, finished) {
        const speech = {text, 'hold': !this.bargeIn};
        this.endSpeech();
        this.speech = speech;
        this.worker?.postMessage(speech.hold ? {'type': 'hold', 'on': true} : {'type': 'saying', text});
        try {
            await finished;
        } catch {
            // Ignore the promise's error - the speaker handles it
        } finally {
            await new Promise((resolve) => {
                setTimeout(resolve, 250);
            });
            if (this.speech === speech) {
                this.endSpeech();
            }
        }
    }

    endSpeech() {
        if (this.speech !== null) {
            this.worker?.postMessage(this.speech.hold ? {'type': 'hold', 'on': false} : {'type': 'saying', 'text': null});
            this.speech = null;
        }
    }


    // Set the context - the current page's command ID (its child commands become active)
    setContext(id) {
        this.context = id;
        this.postContext();
    }

    postContext() {
        this.worker?.postMessage({'type': 'context', 'id': this.context, 'question': this.question?.id ?? null});
    }


    // Ask a question (while or after saying it) - resolves to the answer's choice ({id, values, source}), or null. The
    // timeout starts when the after promise settles (the question is said).
    ask(question, {timeout = 8000, after = null} = {}) {
        this.closeQuestion(null);
        return new Promise((resolve) => {
            const asked = {'id': question, resolve, 'timer': null};
            this.question = asked;
            Promise.resolve(after).catch(() => null).then(() => {
                if (this.question === asked) {
                    asked.timer = setTimeout(() => this.closeQuestion(null), timeout);
                }
            });
            this.postContext();
            this.emit('question', {'id': question, 'open': true, 'answer': null});
        });
    }

    // Answer the open question without speech (a button) - false if no question is open
    answer(id, values = {}) {
        if (this.question === null) {
            return false;
        }
        this.closeQuestion({id, values, 'source': 'click'});
        return true;
    }

    closeQuestion(answer) {
        if (this.question === null) {
            return;
        }
        const {id, resolve, timer} = this.question;
        clearTimeout(timer);
        this.question = null;
        this.postContext();
        if (answer !== null) {
            this.emit('answer', {...answer, 'question': id});
        }
        this.emit('question', {id, 'open': false, 'answer': answer?.id ?? null});
        resolve(answer);
    }

    // Act on a choice - an answer to the open question, or a command (which closes any question)
    act(choice) {
        if (this.question !== null && this.parents.get(choice.id) === this.question.id) {
            this.closeQuestion(choice);
        } else {
            this.closeQuestion(null);
            this.emit('choice', choice);
        }
    }


    onWorkerMessage(data) {
        if (data.type === 'choices') {
            this.emit('choices', data);
            const [top] = data.choices;
            this.acted = top !== undefined && top.probability >= this.minChoice;
            const choice = this.acted ? {
                'id': top.id, 'values': top.values ?? {}, 'source': 'audio', 'probability': top.probability, 'choices': data.choices,
                'none': data.none, 'ms': data.ms
            } : null;

            // A short utterance waits for its transcript (about 65 ms): a filler sound ("hmm") doesn't act. So does one
            // that overlaps the page's speech: if it heard the page's words, only its other words can act.
            this.pending = choice !== null && (data.seconds < SHORT_SPEECH || data.overlap) ? choice : null;
            if (choice !== null && this.pending === null) {
                this.act(choice);
            }
        } else if (data.type === 'transcript') {
            const {pending} = this;
            this.pending = null;
            if (pending !== null && (data.filler || data.echo !== null)) {
                this.acted = false;
            }
            this.emit('transcript', data);
            if (pending !== null && this.acted) {
                this.act(pending);
            } else if (!this.acted && this.textMatch && data.match !== null && !data.filler && (data.echo === null || data.match.exact)) {
                this.act({'id': data.match.id, 'values': data.match.values, 'source': 'text', 'exact': data.match.exact, 'text': data.text, 'ms': data.ms});
            }
        } else if (data.type !== 'loaded') {
            this.emit(data.type, data);
        }
    }
}
