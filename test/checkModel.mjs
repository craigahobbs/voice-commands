// Check the JavaScript model against the PyTorch reference (test/reference.py): the streaming encoder's output, the
// greedy tokens, and the int8 weights' word error rate
// usage: node test/checkModel.mjs <reference directory>
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import {readFileSync} from 'node:fs';
import {readWav} from './wav.mjs';

const reference = process.argv[2];
const root = new URL('..', import.meta.url).pathname;
const vocab = JSON.parse(readFileSync(new URL('../model/moonshine-tiny.json', import.meta.url), 'utf8'));
const load = (path) => {
    const file = readFileSync(path);
    return new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
};
const readF32 = (path) => {
    const file = readFileSync(path);
    return new Float32Array(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));
};
const cases = JSON.parse(readFileSync(`${reference}/reference.json`, 'utf8'));

function normalize(text) {
    return text.toLowerCase().replace(/\bmr\./g, 'mister').replace(/\bmrs\./g, 'missus')
        .replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter((word) => word !== '');
}
function editDistance(ref, hyp) {
    let prev = Array.from({'length': hyp.length + 1}, (_, ix) => ix);
    for (let ix = 1; ix <= ref.length; ix++) {
        const cur = [ix];
        for (let jx = 1; jx <= hyp.length; jx++) {
            cur[jx] = Math.min(prev[jx] + 1, cur[jx - 1] + 1, prev[jx - 1] + (ref[ix - 1] === hyp[jx - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[hyp.length];
}

for (const [name, path] of [['float32', `${root}build/download/model.safetensors`], ['int8', `${root}model/moonshine-tiny-int8.safetensors`]]) {
    const model = load(path);

    // Streaming (100 ms chunks) versus all at once, and versus the reference
    const audio = readWav(`${reference}/${cases[0].name}.wav`);
    const streamed = model.transcription();
    for (let ix = 0; ix < audio.length; ix += 1600) {
        streamed.push(audio.subarray(ix, ix + 1600));
    }
    streamed.finish();
    const whole = model.transcription();
    whole.push(audio);
    whole.finish();
    const a = streamed.encoded(), b = whole.encoded(), ref = readF32(`${reference}/encoder.f32`);
    let sameStream = a.length === b.length, refDiff = 0;
    for (let ix = 0; ix < a.length; ix++) {
        sameStream &&= a[ix] === b[ix];
        refDiff = Math.max(refDiff, Math.abs(a[ix] - ref[ix]));
    }
    console.log(`${name}: streaming encoder identical to whole-utterance: ${sameStream}, frames ${a.length / 320} (reference ${ref.length / 320}), max diff from reference ${refDiff.toExponential(2)}`);

    // Greedy tokens and word error rate
    let same = 0, errors = 0, words = 0;
    for (const testCase of cases) {
        const samples = readWav(`${reference}/${testCase.name}.wav`);
        const transcription = model.transcription();
        transcription.push(samples);
        transcription.finish();
        const {tokens} = model.decode(transcription, Math.floor(samples.length * 6.5 / 16000));
        same += tokens.join() === testCase.ids.join() ? 1 : 0;
        const refWords = normalize(testCase.text);
        words += refWords.length;
        errors += editDistance(refWords, normalize(model.detokenize(tokens)));
    }
    console.log(`${name}: same tokens as PyTorch float32 ${same} of ${cases.length}, WER ${(100 * errors / words).toFixed(2)}%`);
}
