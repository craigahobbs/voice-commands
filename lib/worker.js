// The voice command worker: microphone audio in, command choices out (the listening is lib/listener.js)
//
// Messages in:
//   {type: 'load', modelUrl, vocabUrl, commandsUrl, boost}
//   {type: 'start', port, sampleRate} - audio blocks arrive on the port (from the capture audio worklet)
//   {type: 'stop'}
//   {type: 'context', id, question} - the current page's command ID (its child commands become active), and the question
//     being asked (its answers become active), or null
//   {type: 'hold', on} - ignore the microphone (while the page speaks), dropping any speech in progress
//   {type: 'saying', text} - the page's words while it speaks (null when it's done): speech that overlaps them is
//     checked for them (an echo)
// Messages out:
//   {type: 'progress', loaded, total}, {type: 'loaded', bytes, ms, commands: [{id, parent}]}
//   {type: 'level'}, {type: 'speech'}, {type: 'choices'}, {type: 'transcript'} - see lib/listener.js
//   {type: 'error', message}
import {Listener, SAMPLE_RATE} from './listener.js';
import {CommandChooser} from './chooser.js';
import {Moonshine, parseSafetensors} from './moonshine.js';
import {Resampler} from './audio.js';

let listener = null;
let ready = null;
let port = null;
let resampler = null;


globalThis.onmessage = async ({data}) => {
    try {
        if (data.type === 'load') {
            ready = load(data);
            await ready;
        } else if (data.type === 'start') {
            await ready;
            port?.close();
            ({port} = data);
            resampler = new Resampler(data.sampleRate, SAMPLE_RATE);
            listener.reset();
            port.onmessage = (event) => listener.process(resampler.process(event.data));
        } else if (data.type === 'stop') {
            port?.close();
            port = null;
            listener?.reset();
        } else if (data.type === 'context') {
            await ready;
            listener.chooser.setContext(data.id, data.question ?? null);
        } else if (data.type === 'hold') {
            listener?.hold(data.on);
        } else if (data.type === 'saying') {
            listener?.saying(data.text);
        }
    } catch (error) {
        globalThis.postMessage({'type': 'error', 'message': `${error.message}`});
    }
};


async function load({modelUrl, vocabUrl, commandsUrl, boost}) {
    const start = performance.now();
    const [weights, vocab, commands] = await Promise.all([
        fetchWithProgress(modelUrl),
        fetch(vocabUrl).then((response) => response.json()),
        import(commandsUrl).then((module) => module.default)
    ]);
    const model = new Moonshine(parseSafetensors(weights), vocab);
    listener = new Listener(model, new CommandChooser(commands), {boost, 'post': (message) => globalThis.postMessage(message)});

    // Warm up the JIT with a second of quiet audio
    const warmup = model.transcription();
    warmup.push(new Float32Array(SAMPLE_RATE).map((_, ix) => 0.001 * Math.sin(ix / 7)));
    warmup.finish();
    listener.chooser.choose(model, warmup, {'boost': listener.boost});
    globalThis.postMessage({
        'type': 'loaded', 'bytes': weights.byteLength, 'ms': performance.now() - start,
        'commands': commands.commands.map(({id, parent}) => ({id, parent}))
    });
}


async function fetchWithProgress(url) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Could not load ${url} (${response.status})`);
    }
    // Read into one buffer of the file's size - larger if the server compressed it (Content-Length is then the
    // compressed size)
    const total = Number(response.headers.get('Content-Length') ?? 0);
    const reader = response.body.getReader();
    let bytes = new Uint8Array(total || 1048576);
    let loaded = 0;
    for (;;) {
        const {done, value} = await reader.read();
        if (done) {
            break;
        }
        if (loaded + value.length > bytes.length) {
            const larger = new Uint8Array(Math.max(2 * bytes.length, loaded + value.length));
            larger.set(bytes.subarray(0, loaded));
            bytes = larger;
        }
        bytes.set(value, loaded);
        loaded += value.length;
        globalThis.postMessage({'type': 'progress', loaded, total});
    }
    return loaded === bytes.length ? bytes.buffer : bytes.slice(0, loaded).buffer;
}
