// Show the model's top next tokens along a phrase's token path - where a command's probability goes
// usage: node test/debugPath.mjs <tokenizer.json> <file.wav>=<phrase>... (16 kHz WAV files - test/cache has the validator's)
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import {Tokenizer} from '../build/compileCommands.mjs';
import {readFileSync} from 'node:fs';
import {readWav} from './wav.mjs';
const root = new URL('..', import.meta.url).pathname;
const file = readFileSync(`${root}model/moonshine-tiny-int8.safetensors`);
const vocab = JSON.parse(readFileSync(`${root}model/moonshine-tiny.json`, 'utf8'));
const model = new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
const tokenizer = new Tokenizer(JSON.parse(readFileSync(process.argv[2], 'utf8')));
for (const [wav, phrase] of process.argv.slice(3).map((arg) => arg.split('='))) {
    const transcription = model.transcription();
    transcription.push(readWav(wav));
    transcription.finish();
    const path = [model.startToken, ...tokenizer.encode(phrase)];
    console.log(`\n${wav}: "${phrase}"`);
    const cache = model.decoderCache();
    let total = 0;
    for (let ix = 0; ix < path.length; ix++) {
        const h = model.decoderForward(transcription, cache, [{'token': path[ix], 'parent': ix - 1}]);
        const logprobs = model.logProbabilities(h, 1);
        const top = [...logprobs.keys()].sort((a, b) => logprobs[b] - logprobs[a]).slice(0, 6);
        const want = path[ix + 1] ?? model.endToken;
        total += logprobs[want];
        console.log(`  after ${JSON.stringify(vocab.pieces[path[ix]])}: want ${JSON.stringify(vocab.pieces[want])} ${(100 * Math.exp(logprobs[want])).toFixed(1)}% | ` +
            top.map((token) => `${JSON.stringify(vocab.pieces[token])} ${(100 * Math.exp(logprobs[token])).toFixed(1)}`).join(', '));
    }
    console.log(`  path probability ${(100 * Math.exp(total)).toFixed(1)}%`);
}
