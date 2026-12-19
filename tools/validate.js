// Validate a site's match model (commands.json) against test cases: static checks, the text matcher on the case
// phrases, then the case phrases spoken by macOS voices - heard by PicoHear (favoring the model's phrases), as the page
// hears them, and matched.
//
// usage: node tools/validate.js <cases.json> [options]
//   --commands=<commands.json>  the match model (default commands.json); repeat it to compare models
//   --voices=quick|all|<name>,...  the voices (default quick - 8 accents; all - 28)
//   --text  text checks only (no audio - fast)
//   --min-correct=0.9  pass when commands are acted on correctly at least this often ...
//   --max-false=0.01  ... and "none" cases act at most this often
//   --jobs=<n>  parallel processes (default: the CPU count less two)
//   --failures=<n>  the failing phrases to list per model (default 25)
//   --json=<path>  write every utterance's results
//
// Cases: {"commands": {"<command ID>": ["phrase" or {"phrase", "values"}, ...]}, "none": ["phrase", ...]} - with
// values, the slot values must match, too ({"phrase": "Bet 50.", "values": {"amount": 50}}). Child commands are tested
// on their parent's page (context); top-level commands and "none" on the home page. Spoken audio is cached in
// build/cache/.
import {CommandChooser, isFiller, normalizeText} from '../lib/chooser.js';
import {QUICK_VOICES, VOICES} from './voices.js';
import {compileCommands, expandPhrase} from './compileCommands.js';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {PicoHear} from 'picohear';
import {availableParallelism} from 'node:os';
import {createHash} from 'node:crypto';
import process from 'node:process';
import {readWav} from './wav.js';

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
const worker = option('worker', null);

// Compile the models
const models = commandsPaths.map((path) => {
    const tree = JSON.parse(readFileSync(path, 'utf8'));
    const compiled = compileCommands(tree);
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


// Match what was heard (or the phrase as written) with a model: {id, exact, values} or null - like the page, a filler
// sound ("hmm") doesn't act
function score(model, item, heard = null) {
    model.chooser.setContext(contextFor(model, item), item.question ?? null);
    return heard !== null && isFiller(heard) ? null : model.chooser.matchText(heard ?? item.phrase);
}


// A worker process: speak and hear its share of the utterances, writing JSON lines - each model's hearer favors its
// phrases
if (worker !== null) {
    const [index, count] = worker.split('/').map(Number);
    const picohear = `${root}node_modules/picohear/model/`;
    const [network, words] = ['picohear.safetensors', 'words.bin'].map((name) => new Uint8Array(readFileSync(`${picohear}${name}`)));
    for (const model of models) {
        model.hearer = new PicoHear(network, words);
        model.hearer.expect(model.compiled.expect);
    }
    let seed = 1;
    const noise = (length) => Float32Array.from({length}, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return (seed / 2147483648 - 0.5) * 0.002;
    });
    const utterances = items.flatMap((item) => voices.map((voice) => ({...item, voice})));
    for (let ix = index; ix < utterances.length; ix += count) {
        const utterance = utterances[ix];
        const directory = `${root}build/cache/${utterance.voice.replace(/[^A-Za-z]+/g, '-')}`;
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
        const results = models.map((model) => {
            const heard = model.hearer.transcribe(audio);
            return {heard, 'match': score(model, utterance, heard)};
        });
        console.log(JSON.stringify({ix, results}));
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
                const pattern = Object.values(model.tree.lists[name] ?? {})[0] ?? list.values[0];
                return expandPhrase(pattern, model.tree.words)[0] ?? list.values[0];
            }
            values[name] = Number(min);
            return min;
        }).replace(/[[\]()|<>]/g, ' ');
        const match = score(model, {phrase, 'expect': id});
        if (match?.id !== id || !match.exact || JSON.stringify(match.values) !== JSON.stringify(values)) {
            console.log(`${model.name}: FAIL - the example "${example}" doesn't match ${id} (${match?.id ?? 'no match'})`);
            failed = true;
        }
    }
    const size = JSON.stringify(model.compiled).length;
    console.log(`${model.name}: ${model.compiled.commands.length} commands, ${model.compiled.phrases} phrases, ` +
        `${Object.keys(model.compiled.expect.words).length} expected words, ${(size / 1024).toFixed(0)} KB`);
}

// Is a choice ({id, values}) the item's command, with the item's values (others may be there, too)?
function isCorrect(item, choice) {
    return choice?.id === item.expect && Object.entries(item.values ?? {}).every(([name, value]) => choice.values?.[name] === value);
}


// The text matcher on the case phrases as written
const percent = (count, total) => `${(100 * count / Math.max(total, 1)).toFixed(0).padStart(3)}%`;
const noneCount = (cases.none ?? []).length;
console.log(`\nText matcher on the ${items.length} case phrases as written (${items.length - noneCount} commands, ${noneCount} none):`);
for (const model of models) {
    const tally = {'exact': 0, 'gap': 0, 'wrong': 0, 'missed': 0, 'falseTrigger': 0};
    for (const item of items) {
        const match = score(model, item);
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
    const commandCount = items.length - noneCount;
    console.log(`  ${model.name.padEnd(24)} exact ${percent(tally.exact, commandCount)}, with gaps ${percent(tally.gap, commandCount)}, ` +
        `wrong ${percent(tally.wrong, commandCount)}, missed ${percent(tally.missed, commandCount)}; ` +
        `none acted ${percent(tally.falseTrigger, noneCount)}`);
}
if (args.includes('--text')) {
    process.exit(failed ? 1 : 0);
}

// The spoken cases, in parallel worker processes
const utterances = items.flatMap((item) => voices.map((voice) => ({...item, voice})));
const jobs = Number(option('jobs', Math.max(1, availableParallelism() - 2)));
console.log(`\nSpeaking ${utterances.length} utterances (${items.length} phrases, ${voices.length} voices) in ${jobs} processes...`);
const start = performance.now();
const lines = await Promise.all(Array.from({'length': jobs}, (unused, index) => new Promise((resolve, reject) => {
    const workerArgs = [new URL(import.meta.url).pathname, ...args, `--worker=${index}/${jobs}`];
    const child = spawn(process.execPath, workerArgs, {'stdio': ['ignore', 'pipe', 'inherit']});
    let output = '';
    child.stdout.on('data', (data) => {
        output += data;
    });
    child.on('close', (code) => {
        if (code === 0) {
            resolve(output.trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)));
        } else {
            reject(new Error(`worker ${index} failed`));
        }
    });
})));
const results = lines.flat().sort((first, second) => first.ix - second.ix);
console.log(`Done in ${((performance.now() - start) / 1000).toFixed(0)} s`);
if (option('json', null) !== null) {
    const utteranceResults = results.map(({ix, results: modelResults}) => ({...utterances[ix], 'models': modelResults}));
    writeFileSync(option('json', null), JSON.stringify(utteranceResults));
}

// The report - for each model, how often commands were acted on correctly and how often "none" acted
const commandTotal = results.filter(({ix}) => utterances[ix].expect !== null).length;
const noneTotal = results.length - commandTotal;
console.log(`\nSpoken: ${commandTotal} command utterances, ${noneTotal} none`);
console.log(`  ${'model'.padEnd(24)} correct   wrong  no action   none acted`);
for (const [modelIndex, model] of models.entries()) {
    const tally = {'correct': 0, 'wrong': 0, 'missed': 0, 'falseTrigger': 0};
    for (const {ix, results: modelResults} of results) {
        const {match} = modelResults[modelIndex];
        const utterance = utterances[ix];
        if (utterance.expect === null) {
            tally.falseTrigger += match === null ? 0 : 1;
        } else {
            tally[isCorrect(utterance, match) ? 'correct' : match === null ? 'missed' : 'wrong']++;
        }
    }
    console.log(`  ${model.name.padEnd(24)} ${percent(tally.correct, commandTotal)}    ${percent(tally.wrong, commandTotal)}     ` +
        `${percent(tally.missed, commandTotal)}         ${percent(tally.falseTrigger, noneTotal)}`);
    if (modelIndex === 0) {
        const passed = tally.correct / commandTotal >= Number(option('min-correct', 0.9)) &&
            tally.falseTrigger / Math.max(noneTotal, 1) <= Number(option('max-false', 0.01));
        failed ||= !passed;
    }
}

// Each model's results by voice
for (const [modelIndex, model] of models.entries()) {
    const byVoice = voices.map((voice) => {
        const voiceResults = results.filter(({ix}) => utterances[ix].voice === voice && utterances[ix].expect !== null);
        const correct = voiceResults.filter(({ix, results: modelResults}) => isCorrect(utterances[ix], modelResults[modelIndex].match))
            .length;
        return `${voice.replace(/ \(English \((.*)\)\)/, ' $1')} ${percent(correct, voiceResults.length).trim()}`;
    });
    console.log(`\n${model.name} by voice (correct): ${byVoice.join(', ')}`);
}


// Each model's failing phrases, worst first, with what was heard
const failureCount = Number(option('failures', 25));
for (const [modelIndex, model] of models.entries()) {
    const byPhrase = new Map();
    for (const {ix, results: modelResults} of results) {
        const utterance = utterances[ix];
        const {heard, match} = modelResults[modelIndex];
        const entry = byPhrase.get(utterance.phrase) ?? {'expect': utterance.expect, 'fails': 0, 'got': new Map(), 'heard': []};
        if (utterance.expect === null ? match !== null : !isCorrect(utterance, match)) {
            const values = Object.keys(match?.values ?? {}).length > 0 ? ` ${JSON.stringify(match.values)}` : '';
            const got = match === null ? 'none' : `${match.id}${values}`;
            entry.fails++;
            entry.got.set(got, (entry.got.get(got) ?? 0) + 1);
            entry.heard.push(heard);
        }
        byPhrase.set(utterance.phrase, entry);
    }
    const failures = [...byPhrase].filter(([, entry]) => entry.fails > 0).sort((first, second) => second[1].fails - first[1].fails);
    const worst = failures.length > failureCount ? ` (the worst ${failureCount})` : '';
    console.log(`\n${model.name}: ${failures.length} of ${byPhrase.size} phrases fail with some voice${worst}`);
    for (const [phrase, entry] of failures.slice(0, failureCount)) {
        const got = [...entry.got].map(([id, count]) => `${id} ${count}`).join(', ');
        const heard = [...new Set(entry.heard.map(normalizeText))].slice(0, 2).map((text) => `"${text}"`).join(', ');
        const expected = (entry.expect ?? 'none').padEnd(15);
        console.log(`  ${`"${phrase}"`.padEnd(44)} ${expected} ${entry.fails}/${voices.length} -> ${got}; heard ${heard}`);
    }
}
console.log(`\n${failed ? 'FAIL' : 'PASS'}`);
process.exit(failed ? 1 : 0);
