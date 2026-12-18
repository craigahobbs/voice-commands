// Barge-in with echo - her voice (PicoVox), heard through the microphone at several levels, under answers that start
// while she speaks, through the page's listening pipeline (lib/listener.js) and its rule for acting (lib/voice.js)
// usage: node test/echo.mjs [--voices=quick|all|Name,...] [--raise=10] [--json=results.json]
//   --raise - how much louder (dB) speech must be while she speaks (the voice detector's sayingRaise)
//
// - echo alone: each of her responses, heard back - any action is a false barge-in
// - answers over her: an answer that starts 60% of the way through her question, as she ends, or after - the first
//   action should be the answer
import {QUICK_VOICES, VOICES} from './voices.mjs';
import {Resampler} from '../lib/audio.js';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {CommandChooser} from '../lib/chooser.js';
import {Listener} from '../lib/listener.js';
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import {availableParallelism} from 'node:os';
import compiled from '../lib/commands.js';
import {createHash} from 'node:crypto';
import {readWav} from './wav.mjs';
import {synthesize} from 'picovox';

const root = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const option = (name, value) => args.filter((arg) => arg.startsWith(`--${name}=`)).map((arg) => arg.slice(name.length + 3)).at(-1) ?? value;
const voicesOption = option('voices', 'quick');
const voices = voicesOption === 'quick' ? QUICK_VOICES : voicesOption === 'all' ? VOICES
    : voicesOption.split(',').map((name) => VOICES.find((voice) => voice.startsWith(name)) ?? name);
const worker = option('worker', null);
const MIN_CHOICE = 0.6;
const RATE = 16000;

// A typical test voice's level - the RMS of its active parts (test/cache's WAVs)
const USER_RMS = 0.1;

// Echo levels - her voice's level relative to the user's (dB), or null for none (headphones)
const LEVELS = [null, -30, -20, -10, 0];

// Her questions, and answers to them
const QUESTIONS = [
    {'said': 'Transfer 50 dollars to Mom. Shall I send it?', 'context': 'transfer', 'question': 'yesNo', 'answers': [
        ['Yes.', 'yes'], ['Yes please.', 'yes'], ['Sure.', 'yes'], ['No.', 'no'], ['No thanks.', 'no'], ['Never mind.', 'cancelTransfer']
    ]},
    {'said': 'How much would you like to transfer?', 'context': 'transfer', 'question': 'howMuch', 'answers': [
        ['Fifty dollars.', 'amountAnswer', {'amount': 50}], ['Make it 75 dollars.', 'amountAnswer', {'amount': 75}],
        ['Two hundred dollars.', 'amountAnswer', {'amount': 200}]
    ]},
    {'said': 'Who should I send it to?', 'context': 'transfer', 'question': 'toWhom', 'answers': [
        ['My mom.', 'payeeAnswer', {'payee': 'Mom'}], ['To my dad.', 'payeeAnswer', {'payee': 'Dad'}],
        ['Savings.', 'payeeAnswer', {'payee': 'Savings'}]
    ]},
    {'said': 'Try saying "show my transactions". Want the full list of voice commands?', 'context': null, 'question': 'yesNo', 'answers': [
        ['Yes.', 'yes'], ['No thanks.', 'no']
    ]}
];
const OFFSETS = [0.6, 1, 'after'];

// All of her responses (every style's), with sample values - and the question each asks
const VALUES = {
    'amount': '50', 'payee': 'Mom', 'example': 'show my transactions', 'timeOfDay': 'morning', 'place': 'Seattle',
    'temperature': '47', 'conditions': 'drizzling', 'high': '48', 'low': '42'
};
const QUESTION_OF = {
    'helpExample': 'yesNo', 'offerHelp': 'yesNo', 'frustration': 'yesNo', 'howMuch': 'howMuch', 'toWhom': 'toWhom',
    'sendIt': 'yesNo', 'transferTo': 'yesNo', 'transferToSavings': 'yesNo'
};
const responsesModel = JSON.parse(readFileSync(`${root}responses.json`, 'utf8'));
const responseTexts = [responsesModel.responses, ...Object.values(responsesModel.styles ?? {}).map((style) => style.responses)]
    .flatMap((responses) => Object.entries(responses).flatMap(([key, value]) => [value].flat().map((text) => ({key, text}))))
    .map(({key, text}) => ({key, 'text': text.replace(/\{(\w+)\}/g, (match, name) => VALUES[name] ?? name)}));
const unique = [...new Map(responseTexts.map((item) => [item.text, item])).values()];

const runs = [
    ...unique.flatMap(({key, text}) => LEVELS.filter((level) => level !== null).map((level) => ({
        'kind': 'echo', key, 'said': text, 'context': ['howMuch', 'toWhom', 'transferTo', 'transferToSavings', 'sendIt'].includes(key) ? 'transfer' : null,
        'question': QUESTION_OF[key] ?? null, level
    }))),
    ...QUESTIONS.flatMap(({said, context, question, answers}) => answers.flatMap(([phrase, expect, values = {}]) => voices.flatMap((voice) =>
        OFFSETS.flatMap((offset) => LEVELS.map((level) => ({'kind': 'answer', said, context, question, phrase, expect, values, voice, offset, level}))))))
];


// A worker process: run its share, writing JSON lines
if (worker !== null) {
    const [index, count] = worker.split('/').map(Number);
    const file = readFileSync(`${root}model/moonshine-tiny-int8.safetensors`);
    const vocab = JSON.parse(readFileSync(`${root}model/moonshine-tiny.json`, 'utf8'));
    const model = new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
    const chooser = new CommandChooser(compiled);
    let seed = 1;
    const noise = (length) => Float32Array.from({length}, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return (seed / 2147483648 - 0.5) * 0.006;
    });
    const herSpeech = new Map();
    for (let ix = index; ix < runs.length; ix += count) {
        const run = runs[ix];

        // Her speech at 16 kHz, with a room's echo - some decaying reflections
        if (!herSpeech.has(run.said)) {
            const {samples, sampleRate} = await synthesize(run.said, {'voice': 'female'});
            const resampled = new Resampler(sampleRate, RATE).process(samples);
            const room = new Float32Array(resampled.length + RATE / 10);
            for (const [ms, gain] of [[0, 1], [7, 0.5], [19, 0.35], [31, 0.25], [53, 0.15], [89, 0.1]]) {
                const delay = Math.round(ms * RATE / 1000);
                resampled.forEach((sample, jx) => {
                    room[jx + delay] += gain * sample;
                });
            }
            herSpeech.set(run.said, {'samples': room, 'seconds': resampled.length / RATE});
        }
        const her = herSpeech.get(run.said);

        // The user's speech
        const user = run.kind === 'answer' ? readWav(speechPath(run)) : null;

        // Mix: she starts at 0.5 s; the user at an offset into her speech (or 0.6 s after it); her level is relative to a
        // typical user's (the active parts' RMS)
        const herStart = Math.round(0.5 * RATE);
        const herEnd = herStart + Math.round(her.seconds * RATE);
        const userStart = user === null ? 0 : run.offset === 'after' ? herEnd + Math.round(0.6 * RATE) : herStart + Math.round(run.offset * her.seconds * RATE);
        const length = Math.max(herStart + her.samples.length, userStart + (user?.length ?? 0)) + 2 * RATE;
        const audio = noise(length);
        if (run.level !== null) {
            const gain = (user === null ? USER_RMS : activeRms(user)) / activeRms(her.samples) * 10 ** (run.level / 20);
            her.samples.forEach((sample, jx) => {
                audio[herStart + jx] += gain * sample;
            });
        }
        user?.forEach((sample, jx) => {
            audio[userStart + jx] += sample;
        });

        // Listen, in 2048-sample blocks, saying her words from when she starts until 250 ms after she ends
        const messages = [];
        let now = 0;
        const listener = new Listener(model, chooser, {'sayingRaise': Number(option('raise', 10)), 'post': (message) => messages.push({...message, 'at': now})});
        chooser.setContext(run.context, run.question);
        const sayingEnd = herEnd + Math.round(0.25 * RATE);
        for (let offset = 0; offset < length; offset += 2048) {
            if (offset <= herStart && herStart < offset + 2048) {
                listener.saying(run.said);
            }
            if (offset <= sayingEnd && sayingEnd < offset + 2048) {
                listener.saying(null);
            }
            now = (offset + 2048 - herEnd) / RATE;
            listener.process(audio.slice(offset, offset + 2048));
        }

        // The page's rule (lib/voice.js): the actions
        const actions = [];
        let pending = null;
        let acted = false;
        for (const message of messages) {
            if (message.type === 'choices') {
                const [top] = message.choices;
                acted = top !== undefined && top.probability >= MIN_CHOICE;
                const choice = acted ? {'id': top.id, 'values': top.values ?? {}, 'source': 'audio', 'at': message.at} : null;
                pending = choice !== null && (message.seconds < 1.5 || message.overlap) ? choice : null;
                if (choice !== null && pending === null) {
                    actions.push(choice);
                }
            } else if (message.type === 'transcript') {
                if (pending !== null && (message.filler || message.echo !== null)) {
                    acted = false;
                }
                if (pending !== null && acted) {
                    actions.push({...pending, 'at': message.at});
                } else if (!acted && message.match !== null && !message.filler && (message.echo === null || message.match.exact)) {
                    actions.push({'id': message.match.id, 'values': message.match.values, 'source': 'text', 'at': message.at});
                }
                pending = null;
            }
        }
        const heard = messages.filter((message) => message.type === 'transcript').map(({text, echo}) => ({text, echo}));
        console.log(JSON.stringify({ix, actions, heard}));
    }
    process.exit(0);
}


// Speak the answers (cached like the validator's), then run the workers
for (const run of runs.filter(({kind}) => kind === 'answer')) {
    const path = speechPath(run);
    if (!existsSync(path)) {
        mkdirSync(path.slice(0, path.lastIndexOf('/')), {'recursive': true});
        execFileSync('say', ['-v', run.voice, '-o', `${path}.tmp.wav`, '--data-format=LEI16@16000', run.phrase]);
        renameSync(`${path}.tmp.wav`, path);
    }
}
const jobs = Math.max(1, availableParallelism() - 1);
const results = new Array(runs.length);
await Promise.all(Array.from({'length': jobs}, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, ...args, `--worker=${index}/${jobs}`], {'stdio': ['ignore', 'pipe', 'inherit']});
    let buffer = '';
    child.stdout.on('data', (data) => {
        buffer += data;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines.filter((text) => text.startsWith('{'))) {
            const {ix, actions, heard} = JSON.parse(line);
            results[ix] = {...runs[ix], actions, heard};
        }
    });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${index} exited ${code}`))));
})));
const jsonPath = option('json', null);
if (jsonPath !== null) {
    writeFileSync(jsonPath, JSON.stringify(results));
}

// Report
const pct = (count, total) => `${Math.round(100 * count / total)}%`.padStart(4);
const levelName = (level) => (level === null ? 'no echo' : `echo ${level} dB`);
console.log(`Echo alone - her ${unique.length} responses, heard back: false barge-ins (any action)`);
for (const level of LEVELS.filter((item) => item !== null)) {
    const echo = results.filter((result) => result.kind === 'echo' && result.level === level);
    const acted = echo.filter((result) => result.actions.length > 0);
    console.log(`  ${levelName(level).padEnd(13)} ${String(acted.length).padStart(3)} of ${echo.length}` +
        `${acted.length > 0 ? ` - ${acted.slice(0, 4).map((result) => `"${result.said}" -> ${result.actions[0].id}`).join('; ')}` : ''}`);
}
console.log(`\nAnswers over her - ${voices.length} voices: the first action (correct / wrong / none), correct before she'd have ended,\nand later actions`);
const isCorrect = (result, action) => action?.id === result.expect && Object.entries(result.values).every(([name, value]) => action.values?.[name] === value);
for (const level of LEVELS) {
    const row = OFFSETS.map((offset) => {
        const set = results.filter((result) => result.kind === 'answer' && result.level === level && result.offset === offset);
        const correct = set.filter((result) => isCorrect(result, result.actions[0])).length;
        const none = set.filter((result) => result.actions.length === 0).length;
        const later = set.filter((result) => result.actions.length > 1).length;
        const early = set.filter((result) => isCorrect(result, result.actions[0]) && result.actions[0].at < 0).length;
        return `${offset === 'after' ? 'after her' : `at ${offset * 100}%`}: ${pct(correct, set.length)} / ${pct(set.length - correct - none, set.length)} / ` +
            `${pct(none, set.length)}${offset === 'after' ? '' : `, ${pct(early, set.length)} before she ends`}, ${later} later`;
    });
    console.log(`  ${levelName(level).padEnd(13)} ${row.join('   ')}`);
}


// An utterance's WAV in the speech cache
function speechPath({voice, phrase}) {
    return `${root}test/cache/${voice.replace(/[^A-Za-z]+/g, '-')}/${createHash('sha256').update(phrase).digest('hex').slice(0, 16)}.wav`;
}


// The RMS of a sound's active parts (20 ms frames within 30 dB of the loudest)
function activeRms(samples) {
    const frames = [];
    for (let ix = 0; ix + 320 <= samples.length; ix += 320) {
        frames.push(samples.slice(ix, ix + 320).reduce((total, sample) => total + sample * sample, 0) / 320);
    }
    const loudest = Math.max(...frames);
    const active = frames.filter((power) => power > loudest / 1000);
    return Math.sqrt(active.reduce((total, power) => total + power, 0) / active.length);
}