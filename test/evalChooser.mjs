// Evaluate the command chooser on the spoken test cases (test/makeAudio.sh)
// usage: node test/evalChooser.mjs [model.safetensors]
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import {CommandChooser} from '../lib/chooser.js';
import commands from '../lib/commands.js';
import {readFileSync, readdirSync} from 'node:fs';
import {readWav} from './wav.mjs';

const root = new URL('..', import.meta.url).pathname;
const modelPath = `${root}model/moonshine-tiny-int8.safetensors`;
const boosts = (process.argv.find((arg) => arg.startsWith('--boost='))?.slice(8) ?? '20').split(',').map(Number);
const file = readFileSync(modelPath);
const vocab = JSON.parse(readFileSync(`${root}model/moonshine-tiny.json`, 'utf8'));
let start = performance.now();
const model = new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
console.log(`model loaded in ${(performance.now() - start).toFixed(0)} ms`);
const chooser = new CommandChooser(commands);
const cases = JSON.parse(readFileSync(`${root}test/cases.json`, 'utf8'));

// Quiet noise around the speech, like the voice detector's lead-in and end-of-speech wait
let seed = 1;
const noise = (count) => Float32Array.from({'length': count}, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed / 2147483648 - 0.5) * 0.002;
});

const results = [];
let audioSeconds = 0, encodeMs = 0;
for (const name of readdirSync(`${root}test/audio`).filter((file) => file.endsWith(".wav")).sort()) {
    const [set, ix, voice] = name.replace('.wav', '').split('-');
    const [text, expect = null, context = null] = cases[set][Number(ix)];
    const speech = readWav(`${root}test/audio/${name}`);
    const audio = new Float32Array(4800 + speech.length + 8000);
    audio.set(noise(4800));
    audio.set(speech, 4800);
    audio.set(noise(8000), 4800 + speech.length);
    audioSeconds += audio.length / 16000;

    // Stream the audio, then time the end of speech: finish the encoder and choose
    chooser.setContext(context);
    const transcription = model.transcription();
    start = performance.now();
    for (let offset = 0; offset < audio.length; offset += 1600) {
        transcription.push(audio.subarray(offset, offset + 1600));
    }
    encodeMs += performance.now() - start;
    start = performance.now();
    transcription.finish();
    const result = chooser.choose(model, transcription, {'boost': 1});
    const chooseMs = performance.now() - start;
    start = performance.now();
    const heard = model.detokenize(model.decode(transcription, 64).tokens);
    const transcribeMs = performance.now() - start;
    results.push({set, text, voice, expect, context, heard, chooseMs, transcribeMs, ...result});
}

// Report for each command prior (boost) - recomputed from the raw command and none probabilities
const withBoost = (item, boost) => {
    const total = item.choices.reduce((sum, choice) => sum + choice.probability, 0) * (item.raw.none + item.raw.commands);
    const scale = 1 / (boost * item.raw.commands + item.raw.none);
    return {...item, 'choices': item.choices.map((choice) => ({...choice, 'probability': boost * choice.probability * (item.raw.none + item.raw.commands) * scale})), 'none': item.raw.none * scale, total};
};
const rawResults = results.splice(0);
for (const boost of boosts) {
results.splice(0, results.length, ...rawResults.map((item) => withBoost(item, boost)));
console.log(`\n=== boost ${boost}`);
const pct = (count, total) => `${(100 * count / total).toFixed(0)}%`.padStart(4);
const quantile = (values, q) => values.slice().sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
console.log(`\n${results.length} utterances, ${audioSeconds.toFixed(0)} s of audio; streaming encoder ${(encodeMs / audioSeconds).toFixed(0)} ms per audio second`);
for (const set of ['grammar', 'paraphrase']) {
    const items = results.filter((item) => item.set === set);
    console.log(`\n${set} (${items.length}): top choice correct ${pct(items.filter((item) => item.choices[0].id === item.expect).length, items.length)}`);
    for (const threshold of [0.5, 0.6, 0.7, 0.8, 0.9]) {
        const acted = items.filter((item) => item.choices[0].probability >= threshold);
        const right = acted.filter((item) => item.choices[0].id === item.expect).length;
        console.log(`  threshold ${threshold}: acted correctly ${pct(right, items.length)}, wrong command ${pct(acted.length - right, items.length)}, no action ${pct(items.length - acted.length, items.length)}`);
    }
}
const offTopic = results.filter((item) => item.set === 'offTopic');
console.log(`\noff-topic (${offTopic.length}):`);
for (const threshold of [0.5, 0.6, 0.7, 0.8, 0.9]) {
    console.log(`  threshold ${threshold}: acted (false trigger) ${pct(offTopic.filter((item) => item.choices[0].probability >= threshold).length, offTopic.length)}`);
}
const chooseMs = results.map((item) => item.chooseMs);
const rows = results.map((item) => item.rows);
console.log(`\nend of speech to choices: median ${quantile(chooseMs, 0.5).toFixed(0)} ms, 90th percentile ${quantile(chooseMs, 0.9).toFixed(0)} ms, max ${Math.max(...chooseMs).toFixed(0)} ms`);
console.log(`decoder rows per utterance: median ${quantile(rows, 0.5)}, max ${Math.max(...rows)}; full transcript (display only): median ${quantile(results.map((item) => item.transcribeMs), 0.5).toFixed(0)} ms`);

// Details of the misses at threshold 0.6
console.log('\nmisses at threshold 0.6:');
for (const item of results) {
    const top = item.choices[0];
    const acted = top.probability >= 0.6;
    const miss = item.set === 'offTopic' ? acted : (acted ? top.id !== item.expect : item.set === 'grammar');
    if (miss) {
        console.log(`  [${item.set}] ${item.voice}: "${item.text}" heard "${item.heard}" -> ${top.id} ${(100 * top.probability).toFixed(0)}%, none ${(100 * item.none).toFixed(0)}%`);
    }
}
if (process.argv.includes('--paraphrases')) {
    for (const item of results.filter((entry) => entry.set === 'paraphrase')) {
        console.log(`  ${item.voice}: "${item.text}" heard "${item.heard}" -> ${item.choices[0].id} ${(100 * item.choices[0].probability).toFixed(0)}%, none ${(100 * item.none).toFixed(0)}%`);
    }
}
}

// The closest off-topic calls and the weakest grammar hits (raw, before the prior)
if (process.argv.includes('--margins')) {
    const offTopicRaw = rawResults.filter((item) => item.set === 'offTopic')
        .map((item) => ({...item, 'ratio': item.raw.commands / item.raw.none})).sort((a, b) => b.ratio - a.ratio);
    console.log('\nclosest off-topic (command/none ratio - acts when boost x ratio / (1 + boost x ratio) >= threshold):');
    for (const item of offTopicRaw.slice(0, 8)) {
        console.log(`  ${item.ratio.toExponential(1)} ${item.voice}: "${item.text}" heard "${item.heard}" -> ${item.choices[0].id}`);
    }
    const grammarRaw = rawResults.filter((item) => item.set === 'grammar')
        .map((item) => ({...item, 'ratio': item.raw.commands / item.raw.none})).sort((a, b) => a.ratio - b.ratio);
    console.log('\nweakest grammar hits:');
    for (const item of grammarRaw.slice(0, 10)) {
        console.log(`  ${item.ratio.toExponential(1)} ${item.voice}: "${item.text}" heard "${item.heard}" -> ${item.choices[0].id}`);
    }
}
