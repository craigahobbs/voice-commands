// The voice command worker: microphone audio in, command choices out
//
// Messages in:
//   {type: 'load', modelUrl, vocabUrl, commandsUrl, boost}
//   {type: 'start', port, sampleRate} - audio blocks arrive on the port (from the capture audio worklet)
//   {type: 'stop'}
//   {type: 'context', id, question} - the current page's command ID (its child commands become active), and the question
//     being asked (its answers become active), or null
//   {type: 'hold', on} - ignore the microphone (while the page speaks), dropping any speech in progress
// Messages out:
//   {type: 'progress', loaded, total}, {type: 'loaded', bytes, ms, commands: [{id, parent}]}
//   {type: 'level', level, noise, speaking} - dBFS
//   {type: 'speech'} - speech started
//   {type: 'choices', choices: [{id, probability}], none, rows, seconds, ms} - speech ended
//   {type: 'transcript', text, match, filler, commandWords, words, ms} - what the model heard (it follows the choices),
//     the command it matches, whether it's only a filler sound ("hmm"), and how many of its words begin a command's
//     phrase (of how many)
//     ({id, exact} or null)
//   {type: 'error', message}
import {Resampler, VoiceDetector, audioLevel} from './audio.js';
import {CommandChooser, isFiller} from './chooser.js';
import {Moonshine, parseSafetensors} from './moonshine.js';

const SAMPLE_RATE = 16000;
const FRAME = 320;
const PREROLL_FRAMES = 15;
const CHUNK_FRAMES = 5;
const MAX_SECONDS = 6;

let model = null;
let chooser = null;
let boost = 100;
let ready = null;
let port = null;
let resampler = null;
let detector = null;
let leftover = new Float32Array(0);
let preroll = [];
let pending = [];
let transcription = null;
let speechFrames = 0;
let levelFrames = 0;
let holding = false;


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
            detector = new VoiceDetector();
            reset();
            port.onmessage = (event) => onAudio(event.data);
        } else if (data.type === 'stop') {
            port?.close();
            port = null;
            reset();
        } else if (data.type === 'context') {
            await ready;
            chooser.setContext(data.id, data.question ?? null);
        } else if (data.type === 'hold') {
            holding = data.on;
            reset();
        }
    } catch (error) {
        globalThis.postMessage({'type': 'error', 'message': `${error.message}`});
    }
};


async function load({modelUrl, vocabUrl, commandsUrl, boost: commandBoost}) {
    const start = performance.now();
    boost = commandBoost ?? boost;
    const [weights, vocab, commands] = await Promise.all([
        fetchWithProgress(modelUrl),
        fetch(vocabUrl).then((response) => response.json()),
        import(commandsUrl).then((module) => module.default)
    ]);
    model = new Moonshine(parseSafetensors(weights), vocab);
    chooser = new CommandChooser(commands);

    // Warm up the JIT with a second of quiet audio
    const warmup = model.transcription();
    warmup.push(new Float32Array(SAMPLE_RATE).map((_, ix) => 0.001 * Math.sin(ix / 7)));
    warmup.finish();
    chooser.choose(model, warmup, {boost});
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
    const total = Number(response.headers.get('Content-Length') ?? 0);
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
        const {done, value} = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
        loaded += value.length;
        globalThis.postMessage({'type': 'progress', loaded, total});
    }
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes.buffer;
}


function reset() {
    leftover = new Float32Array(0);
    preroll = [];
    pending = [];
    transcription = null;
    detector?.reset();
}


// Audio from the microphone: resample, split into 20 ms frames, detect speech, and stream speech to the encoder
function onAudio(block) {
    const resampled = resampler.process(block);
    if (holding) {
        return;
    }
    const samples = new Float32Array(leftover.length + resampled.length);
    samples.set(leftover);
    samples.set(resampled, leftover.length);
    let offset = 0;
    for (; offset + FRAME <= samples.length; offset += FRAME) {
        const frame = samples.slice(offset, offset + FRAME);
        const state = detector.process(frame);
        if (++levelFrames % 5 === 0) {
            globalThis.postMessage({'type': 'level', 'level': audioLevel(frame), 'noise': detector.noise, 'speaking': state !== 'silence'});
        }
        if (state === 'silence') {
            preroll.push(frame);
            if (preroll.length > PREROLL_FRAMES) {
                preroll.shift();
            }
        } else if (state === 'start') {
            transcription = model.transcription();
            pending = [...preroll, frame];
            preroll = [];
            speechFrames = pending.length;
            globalThis.postMessage({'type': 'speech'});
        } else if (transcription !== null) {
            pending.push(frame);
            speechFrames++;
            if (state === 'end' || speechFrames * FRAME >= MAX_SECONDS * SAMPLE_RATE) {
                finish();
            } else if (pending.length >= CHUNK_FRAMES) {
                transcription.push(concat(pending));
                pending = [];
            }
        }
    }
    leftover = samples.slice(offset);
}


// Speech ended: finish the encoder, choose, then transcribe (for display)
function finish() {
    const start = performance.now();
    transcription.push(concat(pending));
    transcription.finish();
    const result = chooser.choose(model, transcription, {boost});
    const seconds = transcription.samples / SAMPLE_RATE;
    globalThis.postMessage({'type': 'choices', ...result, seconds, 'ms': performance.now() - start});
    const transcribeStart = performance.now();
    const {tokens} = model.decode(transcription, 64);
    const text = model.detokenize(tokens);
    const wordCount = (part) => part.split(/\s+/).filter((word) => /\w/.test(word)).length;
    const commandWords = wordCount(model.detokenize(tokens.slice(0, chooser.commandStart(tokens) + 1)));
    globalThis.postMessage({
        'type': 'transcript', text, 'match': chooser.matchText(text), 'filler': isFiller(text), commandWords, 'words': wordCount(text),
        'ms': performance.now() - transcribeStart
    });
    transcription = null;
    pending = [];
    detector.reset();
}


function concat(frames) {
    const out = new Float32Array(frames.reduce((total, frame) => total + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
        out.set(frame, offset);
        offset += frame.length;
    }
    return out;
}
