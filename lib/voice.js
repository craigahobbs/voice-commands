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
//   transcript - {text, match, ms} - what the model heard, and the command it matches ({id, exact} or null)
//   error - {message} - including a microphone that disconnects (listening stops) or stops sending audio
//
// The deviceId property chooses the microphone (VoiceCommands.microphones() lists them) - set it, then start().
// hold(promise) ignores the microphone while the page speaks, so it doesn't hear itself.
export class VoiceCommands extends EventTarget {
    constructor({
        commandsUrl,
        minChoice = 0.6,
        boost = 100,
        textMatch = true,
        deviceId = null,
        modelUrl = new URL('../model/moonshine-tiny-int8.safetensors', import.meta.url).href,
        vocabUrl = new URL('../model/moonshine-tiny.json', import.meta.url).href
    }) {
        super();
        this.options = {'commandsUrl': new URL(commandsUrl, document.baseURI).href, modelUrl, vocabUrl, boost};
        this.minChoice = minChoice;
        this.textMatch = textMatch;
        this.deviceId = deviceId;
        this.acted = false;
        this.holds = 0;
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
                        resolve(data);
                    } else if (data.type === 'error' && !this.listening) {
                        reject(new Error(data.message));
                    }
                    this.onWorkerMessage(data);
                };
            });
            this.emit('state', {'state': 'loading', 'message': 'Loading the speech model'});
            this.worker.postMessage({'type': 'load', ...this.options});
            if (this.context !== null) {
                this.worker.postMessage({'type': 'context', 'id': this.context});
            }
        }
        return this.loading;
    }


    // Start listening - call from a user gesture (a click), for the microphone and audio permissions
    async start() {
        if (this.listening) {
            return;
        }
        try {
            // No automatic gain or noise suppression - the model normalizes levels itself, automatic gain confuses the
            // voice detector, and noise suppression can clip short words
            const audio = {'channelCount': 1, 'echoCancellation': true, 'noiseSuppression': false, 'autoGainControl': false};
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


    // Ignore the microphone until a promise settles, and a moment after - while the page speaks
    async hold(promise) {
        if (this.holds++ === 0) {
            this.worker?.postMessage({'type': 'hold', 'on': true});
        }
        try {
            await promise;
        } catch {
            // Ignore the promise's error - the holder handles it
        } finally {
            await new Promise((resolve) => {
                setTimeout(resolve, 250);
            });
            if (--this.holds === 0) {
                this.worker?.postMessage({'type': 'hold', 'on': false});
            }
        }
    }


    // Set the context - the current page's command ID (its child commands become active)
    setContext(id) {
        this.context = id;
        this.worker?.postMessage({'type': 'context', id});
    }


    onWorkerMessage(data) {
        if (data.type === 'choices') {
            this.emit('choices', data);
            const [top] = data.choices;
            this.acted = top !== undefined && top.probability >= this.minChoice;
            if (this.acted) {
                this.emit('choice', {
                    'id': top.id, 'values': top.values ?? {}, 'source': 'audio', 'probability': top.probability, 'choices': data.choices,
                    'none': data.none, 'ms': data.ms
                });
            }
        } else if (data.type === 'transcript') {
            this.emit('transcript', data);
            if (!this.acted && this.textMatch && data.match !== null) {
                this.emit('choice', {'id': data.match.id, 'values': data.match.values, 'source': 'text', 'exact': data.match.exact, 'text': data.text, 'ms': data.ms});
            }
        } else if (data.type !== 'loaded') {
            this.emit(data.type, data);
        }
    }
}
