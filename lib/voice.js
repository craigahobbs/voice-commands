// Voice commands for a web page - everything runs in the page (a worker); no audio leaves the computer.
//
//   const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'minChoice': 0.6});
//   voice.addEventListener('choice', ({detail}) => run(detail.id));
//   button.onclick = () => voice.start();
//
// Events (detail):
//   state - {state: 'loading' | 'listening' | 'off', message}
//   progress - {loaded, total} (model download bytes)
//   level - {level, speaking} (dBFS, about ten a second)
//   speech - {} (speech started)
//   choices - {choices: [{id, probability}], none, rows, seconds, ms} - every utterance's table
//   choice - {id, probability, choices, none, ms} - the top choice, when its probability is at least minChoice
//   transcript - {text, ms} - what the model heard (for display)
//   error - {message}
export class VoiceCommands extends EventTarget {
    constructor({
        commandsUrl,
        minChoice = 0.6,
        boost = 100,
        modelUrl = new URL('../model/moonshine-tiny-int8.safetensors', import.meta.url).href,
        vocabUrl = new URL('../model/moonshine-tiny.json', import.meta.url).href
    }) {
        super();
        this.options = {'commandsUrl': new URL(commandsUrl, document.baseURI).href, modelUrl, vocabUrl, boost};
        this.minChoice = minChoice;
        this.worker = null;
        this.loading = null;
        this.audio = null;
        this.context = null;
        this.listening = false;
    }


    emit(type, detail = {}) {
        this.dispatchEvent(new CustomEvent(type, {detail}));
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
            const stream = await navigator.mediaDevices.getUserMedia(
                {'audio': {'channelCount': 1, 'echoCancellation': true, 'noiseSuppression': true, 'autoGainControl': true}}
            );
            const context = new AudioContext();
            this.audio = {stream, context};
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
            this.listening = true;
            this.emit('state', {'state': 'listening', 'message': `Listening (model ${(loaded.bytes / 1e6).toFixed(0)} MB, ready in ${(loaded.ms / 1000).toFixed(1)} s)`});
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


    // Set the context - the current page's command ID (its child commands become active)
    setContext(id) {
        this.context = id;
        this.worker?.postMessage({'type': 'context', id});
    }


    onWorkerMessage(data) {
        if (data.type === 'choices') {
            this.emit('choices', data);
            const [top] = data.choices;
            if (top !== undefined && top.probability >= this.minChoice) {
                this.emit('choice', {'id': top.id, 'probability': top.probability, 'choices': data.choices, 'none': data.none, 'ms': data.ms});
            }
        } else if (data.type !== 'loaded') {
            this.emit(data.type, data);
        }
    }
}
