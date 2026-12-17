// Speak phrases with the macOS English voices and show what the model hears and how the commands score
// usage: node test/probe.mjs [--context=<command ID>] [--voices=all|<name>,...] [--boost=100] "<phrase>"...
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {CommandChooser} from '../lib/chooser.js';
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import commands from '../lib/commands.js';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {readWav} from './wav.mjs';
import {tmpdir} from 'node:os';

// The regular (not novelty) English voices
export const VOICES = [
    'Aman (English (India))', 'Daniel (English (UK))', 'Eddy (English (UK))', 'Eddy (English (US))', 'Flo (English (UK))',
    'Flo (English (US))', 'Fred', 'Grandma (English (UK))', 'Grandma (English (US))', 'Grandpa (English (UK))',
    'Grandpa (English (US))', 'Junior', 'Karen', 'Kathy', 'Moira (English (Ireland))', 'Ralph', 'Reed (English (UK))',
    'Reed (English (US))', 'Rishi', 'Rocko (English (UK))', 'Rocko (English (US))', 'Samantha (English (US))',
    'Sandy (English (UK))', 'Sandy (English (US))', 'Shelley (English (UK))', 'Shelley (English (US))', 'Tara', 'Tessa'
];

const root = new URL('..', import.meta.url).pathname;
const options = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => arg.slice(2).split('=')));
const phrases = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const voices = !options.voices || options.voices === 'all' ? VOICES : options.voices.split(',').map((name) => VOICES.find((voice) => voice.startsWith(name)) ?? name);
const boost = Number(options.boost ?? 100);

const file = readFileSync(`${root}model/moonshine-tiny-int8.safetensors`);
const vocab = JSON.parse(readFileSync(`${root}model/moonshine-tiny.json`, 'utf8'));
const model = new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
const chooser = new CommandChooser(commands);
chooser.setContext(options.context ?? null);

// Quiet noise around the speech, like the voice detector's lead-in and end-of-speech wait
let seed = 1;
const noise = (count) => Float32Array.from({'length': count}, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return (seed / 2147483648 - 0.5) * 0.002;
});

const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'probe-'));
try {
    for (const phrase of phrases) {
        console.log(`\n"${phrase}"${options.context ? ` (on ${options.context})` : ''}`);
        const tops = new Map();
        for (const voice of voices) {
            const path = join(scratch, 'phrase.wav');
            execFileSync('say', ['-v', voice, '-o', path, '--data-format=LEI16@16000', phrase]);
            const speech = readWav(path);
            const audio = new Float32Array(4800 + speech.length + 8000);
            audio.set(noise(4800));
            audio.set(speech, 4800);
            audio.set(noise(8000), 4800 + speech.length);
            const transcription = model.transcription();
            transcription.push(audio);
            transcription.finish();
            const {choices, none} = chooser.choose(model, transcription, {boost});
            const heard = model.detokenize(model.decode(transcription, 64).tokens);
            const [top] = choices;
            const label = top.probability >= none ? top.id : 'none';
            tops.set(label, (tops.get(label) ?? 0) + 1);
            console.log(`  ${voice.padEnd(26)} ${label.padEnd(16)} ${(100 * Math.max(top.probability, none)).toFixed(0).padStart(3)}%  heard "${heard}"`);
        }
        console.log(`  => ${[...tops].map(([label, count]) => `${label} ${count}`).join(', ')} of ${voices.length}`);
    }
} finally {
    rmSync(scratch, {'recursive': true, 'force': true});
}
