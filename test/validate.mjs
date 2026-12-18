// Validate a site's match model (commands.json) against test cases: static checks, the text matcher on the case
// phrases, then the case phrases spoken by macOS voices - the audio choice, the text fallback, and both combined.
//
// usage: node test/validate.mjs <cases.json> [options]
//   --commands=<commands.json>  the match model (default commands.json); repeat it to compare models
//   --voices=quick|all|<name>,...  the voices (default quick - 8 accents; all - 28)
//   --text  text checks only (no audio - fast)
//   --threshold=0.6  the audio choice's minimum probability (minChoice)
//   --boost=100  the command prior
//   --min-correct=0.9  pass when commands are acted on correctly at least this often (combined) ...
//   --max-false=0.01  ... and "none" cases act at most this often
//   --jobs=<n>  parallel processes (default: the CPU count less two)
//   --failures=<n>  the failing phrases to list per model (default 25)
//   --json=<path>  write every utterance's results
//
// Cases: {"commands": {"<command ID>": ["phrase" or {"phrase", "values"}, ...]}, "none": ["phrase", ...]} - with
// values, the slot values must match, too ({"phrase": "Bet 50.", "values": {"amount": 50}}). Child commands are tested
// on their parent's page (context); top-level commands and "none" on the home page. Spoken audio is cached in
// test/cache/.
import {CommandChooser, isFiller, normalizeText} from '../lib/chooser.js';
import {Moonshine, parseSafetensors} from '../lib/moonshine.js';
import {QUICK_VOICES, VOICES} from './voices.mjs';
import {Tokenizer, compileCommands, expandPhrase} from '../build/compileCommands.mjs';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import {createHash} from 'node:crypto';
import {readWav} from './wav.mjs';

const root = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const option = (name, value) => args.filter((arg) => arg.startsWith(`--${name}=`)).map((arg) => arg.slice(name.length + 3)).at(-1) ?? value;
const casesPath = args.find((arg) => !arg.startsWith('--'));
const commandsPaths = args.filter((arg) => arg.startsWith('--commands=')).map((arg) => arg.slice(11));
if (commandsPaths.length === 0) {
    commandsPaths.push(`${root}commands.json`);
}
const voicesOption = option('voices', 'quick');
const voices = voicesOption === 'quick' ? QUICK_VOICES : voicesOption === 'all' ? VOICES
    : voicesOption.split(',').map((name) => VOICES.find((voice) => voice.startsWith(name)) ?? name);
const threshold = Number(option('threshold', 0.6));
const boost = Number(option('boost', 100));
const worker = option('worker', null);

// Compile the models
const tokenizer = new Tokenizer(JSON.parse(readFileSync(`${root}build/download/tokenizer.json`, 'utf8')));
const models = commandsPaths.map((path) => {
    const tree = JSON.parse(readFileSync(path, 'utf8'));
    const compiled = compileCommands(tree, tokenizer, 1);
    return {'name': path.split('/').pop(), tree, compiled, 'chooser': new CommandChooser(compiled)};
});

// The cases, with their contexts
const cases = JSON.parse(readFileSync(casesPath, 'utf8'));
const items = [];
// - a case is a phrase, or {phrase, values, context, question} - its context is its command's parent (a page, or a
//   question), or the given context (a page, or "yesNo" - a question is open), and the question open on that page
for (const [id, phrases] of Object.entries(cases.commands)) {
    for (const phrase of phrases) {
        items.push(typeof phrase === 'string' ? {phrase, 'expect': id} : {...phrase, 'expect': id});
    }
}
for (const phrase of cases.none ?? []) {
    items.push(typeof phrase === 'string' ? {phrase, 'expect': null} : {...phrase, 'expect': null});
}
const contextOf = (model, id) => model.compiled.commands.find((command) => command.id === id)?.parent ?? null;
const contextFor = (model, item) => item.context ?? (item.expect === null ? null : contextOf(model, item.expect));


// Score one utterance's audio (or transcript only) with a model: {audio: {id, probability, filler}, text: {id, exact} | null}
// - like the page, a short utterance (under 1.5 s) whose transcript is a filler sound ("hmm") doesn't act
function score(model, item, transcription, heard, seconds) {
    model.chooser.setContext(contextFor(model, item), item.question ?? null);
    const filler = typeof heard === 'string' && isFiller(heard);
    const result = {'text': filler ? null : model.chooser.matchText(heard ?? item.phrase)};
    if (transcription !== null) {
        const {choices, none} = model.chooser.choose(model.model, transcription, {boost});
        result.audio = {'id': choices[0].id, 'probability': choices[0].probability, none, 'values': choices[0].values, 'filler': filler && seconds < 1.5};
    }
    return result;
}


// A worker process: speak and score its share of the utterances, writing JSON lines
if (worker !== null) {
    const [index, count] = worker.split('/').map(Number);
    const file = readFileSync(`${root}model/moonshine-tiny-int8.safetensors`);
    const vocab = JSON.parse(readFileSync(`${root}model/moonshine-tiny.json`, 'utf8'));
    const model = new Moonshine(parseSafetensors(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)), vocab);
    for (const item of models) {
        item.model = model;
    }
    let seed = 1;
    const noise = (length) => Float32Array.from({length}, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return (seed / 2147483648 - 0.5) * 0.002;
    });
    const utterances = items.flatMap((item) => voices.map((voice) => ({...item, voice})));
    for (let ix = index; ix < utterances.length; ix += count) {
        const utterance = utterances[ix];
        const directory = `${root}test/cache/${utterance.voice.replace(/[^A-Za-z]+/g, '-')}`;
        const path = `${directory}/${createHash('sha256').update(utterance.phrase).digest('hex').slice(0, 16)}.wav`;
        if (!existsSync(path)) {
            mkdirSync(directory, {'recursive': true});
            execFileSync('say', ['-v', utterance.voice, '-o', `${path}.tmp.wav`, '--data-format=LEI16@16000', utterance.phrase]);
            renameSync(`${path}.tmp.wav`, path);
        }

        // Quiet noise around the speech, like the voice detector's lead-in and end-of-speech wait
        const speech = readWav(path);
        const audio = new Float32Array(4800 + speech.length + 8000);
        audio.set(noise(4800));
        audio.set(speech, 4800);
        audio.set(noise(8000), 4800 + speech.length);
        const transcription = model.transcription();
        transcription.push(audio);
        transcription.finish();
        const heard = model.detokenize(model.decode(transcription, 64).tokens);
        const results = models.map((item) => score(item, utterance, transcription, heard, speech.length / 16000));
        console.log(JSON.stringify({ix, heard, results}));
    }
    process.exit(0);
}


// Static checks - every case's command exists, and every example matches its own command
let failed = false;
for (const model of models) {
    const ids = new Set(model.compiled.commands.map((command) => command.id));
    for (const id of Object.keys(cases.commands).filter((caseId) => !ids.has(caseId))) {
        console.log(`${model.name}: FAIL - the cases have a command it doesn't: ${id}`);
        failed = true;
    }
    const examples = [];
    const walk = (nodes) => nodes.forEach((node) => {
        examples.push(...(node.examples ?? []).map((example) => ({'id': node.id, example})));
        walk(node.commands ?? []);
    });
    walk(model.tree.commands);
    for (const {id, example} of examples) {
        // Number slots get their smallest value, list slots their first
        const values = {};
        const phrase = example.replace(/\{(\w+)(?::(\d+)-\d+)?\}/g, (slot, name, min = '0') => {
            const list = model.compiled.lists.find((item) => item.name === name);
            if (list !== undefined) {
                [values[name]] = list.values;
                return expandPhrase(Object.values(model.tree.lists[name] ?? {})[0] ?? list.values[0], model.tree.words)[0] ?? list.values[0];
            }
            values[name] = Number(min);
            return min;
        }).replace(/[[\]()|<>]/g, ' ');
        const match = score(model, {phrase, 'expect': id}, null, null).text;
        if (match?.id !== id || !match.exact || JSON.stringify(match.values) !== JSON.stringify(values)) {
            console.log(`${model.name}: FAIL - the example "${example}" doesn't match ${id} (${match?.id ?? 'no match'})`);
            failed = true;
        }
    }
    const size = JSON.stringify(model.compiled).length;
    console.log(`${model.name}: ${model.compiled.commands.length} commands, ${model.compiled.phrases} phrases, ` +
        `${model.compiled.graph.tokens.length} graph nodes, ${(size / 1024).toFixed(0)} KB`);
}

// Is a choice ({id, values}) the item's command, with the item's values (others may be there, too)?
function isCorrect(item, choice) {
    return choice?.id === item.expect && Object.entries(item.values ?? {}).every(([name, value]) => choice.values?.[name] === value);
}


// The text matcher on the case phrases as written
const percent = (count, total) => `${(100 * count / Math.max(total, 1)).toFixed(0).padStart(3)}%`;
console.log(`\nText matcher on the ${items.length} case phrases as written (${items.length - (cases.none ?? []).length} commands, ${(cases.none ?? []).length} none):`);
for (const model of models) {
    const tally = {'exact': 0, 'gap': 0, 'wrong': 0, 'missed': 0, 'falseTrigger': 0};
    for (const item of items) {
        const match = score(model, item, null, null).text;
        if (item.expect === null) {
            tally.falseTrigger += match === null ? 0 : 1;
        } else if (match === null) {
            tally.missed++;
        } else if (!isCorrect(item, match)) {
            tally.wrong++;
        } else {
            tally[match.exact ? 'exact' : 'gap']++;
        }
    }
    const commandCount = items.length - (cases.none ?? []).length;
    console.log(`  ${model.name.padEnd(24)} exact ${percent(tally.exact, commandCount)}, with gaps ${percent(tally.gap, commandCount)}, ` +
        `wrong ${percent(tally.wrong, commandCount)}, missed ${percent(tally.missed, commandCount)}; none acted ${percent(tally.falseTrigger, (cases.none ?? []).length)}`);
}
if (args.includes('--text')) {
    process.exit(failed ? 1 : 0);
}

// The spoken cases, in parallel worker processes
const utterances = items.flatMap((item) => voices.map((voice) => ({...item, voice})));
const jobs = Number(option('jobs', Math.max(1, availableParallelism() - 2)));
console.log(`\nSpeaking ${utterances.length} utterances (${items.length} phrases, ${voices.length} voices) in ${jobs} processes...`);
const start = performance.now();
const lines = await Promise.all(Array.from({'length': jobs}, (_, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, ...args, `--worker=${index}/${jobs}`], {'stdio': ['ignore', 'pipe', 'inherit']});
    let output = '';
    child.stdout.on('data', (data) => {
        output += data;
    });
    child.on('close', (code) => (code === 0 ? resolve(output.trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line))) : reject(new Error(`worker ${index} failed`))));
})));
const results = lines.flat().sort((first, second) => first.ix - second.ix);
console.log(`Done in ${((performance.now() - start) / 1000).toFixed(0)} s`);
if (option('json', null) !== null) {
    writeFileSync(option('json', null), JSON.stringify(results.map(({ix, heard, results: modelResults}) => ({...utterances[ix], heard, 'models': modelResults}))));
}

// The report - for each model and method, how often commands were acted on correctly and how often "none" acted
const methods = {
    'audio': ({audio}) => (audio.probability >= threshold && !audio.filler ? audio : null),
    'text, exact': ({text}) => (text?.exact ? text : null),
    'text': ({text}) => text,
    'audio, then text': ({audio, text}) => (audio.probability >= threshold ? (audio.filler ? null : audio) : text)
};
const commandTotal = results.filter(({ix}) => utterances[ix].expect !== null).length;
const noneTotal = results.length - commandTotal;
console.log(`\nSpoken: ${commandTotal} command utterances, ${noneTotal} none (audio threshold ${threshold}, boost ${boost})`);
console.log(`  ${'model'.padEnd(24)} ${'method'.padEnd(17)} correct   wrong  no action   none acted`);
for (const [modelIndex, model] of models.entries()) {
    for (const [method, decide] of Object.entries(methods)) {
        const tally = {'correct': 0, 'wrong': 0, 'missed': 0, 'falseTrigger': 0};
        for (const {ix, results: modelResults} of results) {
            const choice = decide(modelResults[modelIndex]);
            const utterance = utterances[ix];
            if (utterance.expect === null) {
                tally.falseTrigger += choice === null ? 0 : 1;
            } else {
                tally[isCorrect(utterance, choice) ? 'correct' : choice === null ? 'missed' : 'wrong']++;
            }
        }
        console.log(`  ${model.name.padEnd(24)} ${method.padEnd(17)} ${percent(tally.correct, commandTotal)}    ${percent(tally.wrong, commandTotal)}     ${percent(tally.missed, commandTotal)}         ${percent(tally.falseTrigger, noneTotal)}`);
        if (method === 'audio, then text' && modelIndex === 0) {
            const passed = tally.correct / commandTotal >= Number(option('min-correct', 0.9)) && tally.falseTrigger / Math.max(noneTotal, 1) <= Number(option('max-false', 0.01));
            failed ||= !passed;
        }
    }
}

// Each model's combined method by voice, and at other audio thresholds
for (const [modelIndex, model] of models.entries()) {
    const byVoice = voices.map((voice) => {
        const voiceResults = results.filter(({ix}) => utterances[ix].voice === voice && utterances[ix].expect !== null);
        const correct = voiceResults.filter(({ix, results: modelResults}) => isCorrect(utterances[ix], methods['audio, then text'](modelResults[modelIndex]))).length;
        return `${voice.replace(/ \(English \((.*)\)\)/, ' $1')} ${percent(correct, voiceResults.length).trim()}`;
    });
    console.log(`\n${model.name} by voice (combined, correct): ${byVoice.join(', ')}`);
    const sweep = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((level) => {
        let correct = 0;
        let falseTriggers = 0;
        for (const {ix, results: {[modelIndex]: {audio, text}}} of results) {
            const choice = audio.probability >= level ? (audio.filler ? null : audio) : text;
            if (utterances[ix].expect === null) {
                falseTriggers += choice === null ? 0 : 1;
            } else {
                correct += isCorrect(utterances[ix], choice) ? 1 : 0;
            }
        }
        return `${level}: ${percent(correct, commandTotal).trim()} / ${percent(falseTriggers, noneTotal).trim()}`;
    });
    console.log(`${model.name} by threshold (combined, correct / none acted): ${sweep.join(', ')}`);
}


// Each model's failing phrases (combined method), worst first, with what the model heard
const failureCount = Number(option('failures', 25));
for (const [modelIndex, model] of models.entries()) {
    const byPhrase = new Map();
    for (const {ix, heard, results: modelResults} of results) {
        const utterance = utterances[ix];
        const choice = methods['audio, then text'](modelResults[modelIndex]);
        const entry = byPhrase.get(utterance.phrase) ?? {'expect': utterance.expect, 'fails': 0, 'got': new Map(), 'heard': []};
        if (utterance.expect === null ? choice !== null : !isCorrect(utterance, choice)) {
            const got = choice === null ? 'none' : `${choice.id}${Object.keys(choice.values ?? {}).length > 0 ? ` ${JSON.stringify(choice.values)}` : ''}`;
            entry.fails++;
            entry.got.set(got, (entry.got.get(got) ?? 0) + 1);
            entry.heard.push(heard);
        }
        byPhrase.set(utterance.phrase, entry);
    }
    const failures = [...byPhrase].filter(([, entry]) => entry.fails > 0).sort((first, second) => second[1].fails - first[1].fails);
    console.log(`\n${model.name}: ${failures.length} of ${byPhrase.size} phrases fail with some voice${failures.length > failureCount ? ` (the worst ${failureCount})` : ''}`);
    for (const [phrase, entry] of failures.slice(0, failureCount)) {
        const got = [...entry.got].map(([id, count]) => `${id} ${count}`).join(', ');
        const heard = [...new Set(entry.heard.map(normalizeText))].slice(0, 2).map((text) => `"${text}"`).join(', ');
        console.log(`  ${`"${phrase}"`.padEnd(44)} ${(entry.expect ?? 'none').padEnd(15)} ${entry.fails}/${voices.length} -> ${got}; heard ${heard}`);
    }
}
console.log(`\n${failed ? 'FAIL' : 'PASS'}`);
process.exit(failed ? 1 : 0);
