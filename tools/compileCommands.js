#!/usr/bin/env node
// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Compile a site's command tree (JSON) into a JavaScript module - the site imports it, and gives it to VoiceCommands.
//
// usage: voice-commands-compile <commands.json> <out.js>
//
// Each command's examples and phrase patterns become regular expressions that match what PicoHear hears (the
// transcript), and expected phrases - a phrase model the speech recognizer favors (PicoHear's phraseModel). Phrase
// pattern syntax:
//
//   [words]     optional
//   (a | b)     a choice - "a | b" alone is one, too
//   <name>      a named word group, from the tree's "words" - "<show> my balance"
//   ...         a gap of up to three words ("... help ..."); a phrase with gaps matches only if no phrase matches
//               exactly, and its expected phrases are its parts
//   {name:a-b}  a number slot from a to b - "bet {amount:1-500}", "${amount:1-500}"; the match has the value
//               ({amount: 50})
//   {list}      a list slot - one of the list's values, a word of its own - "transfer to {payee}"; the match has the
//               value ({payee: "Mom"})
//   {list=V}    a fixed value - no words, but the match has the list's value V: "save <amount> {payee=Savings}"
//
// A number is written in digits ("show the last 25 transactions") - as PicoHear writes it, and as the transcript's
// number words are read ("twenty five" is 25).
//
// The tree: {site, words: {name: pattern}, lists: {name: {value: pattern} or [value]}, prefixes: [pattern], suffixes:
// [pattern], commands: [{id, description, help, examples: [pattern], phrases: [pattern], commands: [...]}], questions:
// [{id, description, help, answers: [{id, description, examples, phrases}]}]} - only commands is required, and a key
// that isn't one of these is an error (TREE, below). Prefixes and suffixes are optional around every command phrase
// ("please", "for me") - but not answers, which are replies ("yes please" is an answer's phrase).
//
// A phrase is one command's among the commands active together (lib/chooser.js's setContext) - the top-level commands,
// and a page's (its command's children) with the pages' above it. Pages apart can say the same words ("next"), as can
// two questions' answers; an answer and a command can't (a question can be asked anywhere).
// A command's or question's help is what spoken help says of it, after "you can" ("check your balance", "say yes or
// no" - lib/chooser.js's spokenHelp); those without it aren't mentioned. A command with child commands and no examples
// or phrases is a page that isn't said - a context for its children (a page reached from another, without that page's
// commands): its regular expression never matches.

import {COMMANDS_FORMAT, CommandChooser, normalizeText} from '../lib/chooser.js';
import {phraseModel, phraseTriples} from 'picohear';
import {readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {setPronouncer, textToPhrases} from 'picovox/lib/lexicon.js';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadG2p} from 'picovox/lib/g2p.js';
import process from 'node:process';
import {speechText} from 'picovox/lib/sentences.js';

// PicoVox's pronouncer - and one that doesn't choose a word's reading from its context (its first reading)
const {g2pModel} = await import('picovox/lib/models/g2pModel.js');
const pronounce = await loadG2p(g2pModel);
const pronounceFirst = Object.assign((word) => pronounce(word, 0), {'spelled': pronounce.spelled});


// The longest gap, in words
const GAP_WORDS = 3;

// A slot in a word - a list slot ({name}) or a number slot ({name:min-max})
const SLOT = /\{(\w+)(?::(\d+)-(\d+))?\}/g;

// A fixed list value - {list=value}
const FIXED = /^\{(\w+)=([^}\s]+)\}$/;
const spokenWords = (phrase) => phrase.split(' ').filter((word) => !FIXED.test(word)).join(' ');
const MAX_SLOT = 1000000;

// A number slot's numbers in the expected phrases - a sample, each first and last number word (one to nineteen, the
// tens, hundreds, and thousands); and in each pattern's first phrase every number (how number words follow each other):
// each to a hundred, then each ten to a thousand, then each hundred
const SAMPLE_NUMBERS = [
    ...Array.from({'length': 20}, (unused, ix) => ix + 1), 25, 30, 40, 50, 60, 70, 80, 90, 100, 150, 200, 300, 400, 500, 600, 700,
    800, 900, 1000, 1200, 1500, 2000, 2500, 5000, 10000
];
const ALL_NUMBERS = [
    ...Array.from({'length': 100}, (unused, ix) => ix + 1), ...Array.from({'length': 90}, (unused, ix) => 110 + 10 * ix),
    ...Array.from({'length': 90}, (unused, ix) => 1100 + 100 * ix), 10000
];

// The filler sounds - expected, so a filler is heard as one (the chooser's isFiller), not as a command
const FILLERS = ['hmm', 'mm', 'mhm', 'huh', 'uh', 'um', 'ah', 'oh', 'er'];

// How often a suffix follows a command phrase ("please", "for me"), for every time one ends - chosen on the dev cases
// (with PicoHear 1.0.1 - 0.1, 0.3, and 1: 91.5%, 91.4%, and 91.4% correct, 3 utterances apart; none, 91.1%)
const SUFFIX_RATE = 0.3;

// How much of some phrases ([phrase, weight] - its weight) has each word at a position (0, the first; -1, the last)
function wordCounts(phrases, at) {
    const counts = new Map();
    for (const [{text}, weight] of phrases) {
        const word = text.split(' ').at(at);
        counts.set(word, (counts.get(word) ?? 0) + weight);
    }
    return counts;
}


// Parse a phrase pattern into a sequence of items: {word}, {gap}, or {options: [sequence], optional}
export function parsePattern(pattern, words = {}, depth = 0) {
    if (depth > 10) {
        throw new Error(`Word groups nest too deeply in "${pattern}"`);
    }
    const symbols = pattern.match(/\.\.\.|<[^>]*>|[[\]()|]|[^\s[\]()|<>]+|\S/g) ?? [];
    let pos = 0;
    const parseSequence = () => {
        const sequence = [];
        while (pos < symbols.length && !']|)'.includes(symbols[pos])) {
            const symbol = symbols[pos++];
            if (symbol === '[' || symbol === '(') {
                const close = symbol === '[' ? ']' : ')';
                const options = [parseSequence()];
                while (symbols[pos] === '|') {
                    pos++;
                    options.push(parseSequence());
                }
                if (symbols[pos++] !== close) {
                    throw new Error(`Expected "${close}" in phrase "${pattern}"`);
                }
                sequence.push({options, 'optional': symbol === '['});
            } else if (symbol === '...') {
                sequence.push({'gap': true});
            } else if (symbol === '<' || symbol === '>') {
                throw new Error(`Unexpected "${symbol}" in phrase "${pattern}"`);
            } else if (symbol.startsWith('<')) {
                const name = symbol.slice(1, -1);
                if (!Object.hasOwn(words, name)) {
                    throw new Error(`Unknown word group "${name}" in phrase "${pattern}"`);
                }
                sequence.push({'options': [parsePattern(words[name], words, depth + 1)], 'optional': false});
            } else {
                if (/[{}]/.test(symbol.replace(SLOT, '')) && !FIXED.test(symbol)) {
                    throw new Error(`Bad slot "${symbol}" in phrase "${pattern}" - {name:min-max}, {list}, or {list=value}`);
                }
                sequence.push({'word': symbol});
            }
        }
        return sequence;
    };

    // The pattern - a sequence, or a choice of sequences ("a | b")
    const options = [parseSequence()];
    while (symbols[pos] === '|') {
        pos++;
        options.push(parseSequence());
    }
    if (pos !== symbols.length) {
        throw new Error(`Unexpected "${symbols[pos]}" in phrase "${pattern}"`);
    }
    return options.length === 1 ? options[0] : [{options, 'optional': false}];
}


// Expand a parsed pattern into its phrases (a gap is "...")
function expandSequence(sequence) {
    let results = [[]];
    for (const item of sequence) {
        let options;
        if ('word' in item) {
            options = [[item.word]];
        } else if ('gap' in item) {
            options = [['...']];
        } else {
            options = item.options.flatMap(expandSequence);
            if (item.optional) {
                options.push([]);
            }
        }
        results = results.flatMap((result) => options.map((option) => [...result, ...option]));
    }
    return results;
}


// Expand a phrase pattern into its phrases
export function expandPhrase(pattern, words = {}) {
    const phrases = expandSequence(parsePattern(pattern, words)).map((phrase) => phrase.join(' '));
    return [...new Set(phrases.filter((phrase) => phrase !== ''))];
}


// A parsed pattern's regular expression source, for normalized text with a space after each word. Without gaps, a
// gap never matches. A slot is a named group of digits - "s<slot index>_<count>".
function sequenceRegex(sequence, gaps, slots) {
    const literal = (text) => normalizeText(text).split(' ').filter((word) => word !== '')
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return sequence.map((item) => {
        if ('word' in item) {
            if (!item.word.includes('{')) {
                return literal(item.word).map((word) => `${word} `).join('');
            }
            const fixed = FIXED.exec(item.word);
            if (fixed !== null) {
                // A fixed list value - an empty named group
                const list = slots.lists.findIndex(({name}) => name === fixed[1]);
                const value = list < 0 ? -1 : slots.lists[list].values.indexOf(fixed[2]);
                if (value < 0) {
                    throw new Error(`Unknown list value "${item.word}"`);
                }
                slots.groups += 1;
                return `(?<l${list}v${value}_${slots.groups}>)`;
            }
            const list = listIndex(slots, item.word);
            if (list >= 0) {
                // A list slot - a named group for each value
                return `(?:${slots.lists[list].patterns.map((pattern, value) => {
                    slots.groups += 1;
                    return `(?<l${list}v${value}_${slots.groups}>${sequenceRegex(parsePattern(pattern, slots.words), false, slots)})`;
                }).join('|')})`;
            }
            const parts = item.word.split(/(\{[^}]*\})/).map((part) => {
                if (!part.startsWith('{')) {
                    return literal(part).join(' ');
                }
                const index = slotIndex(slots, part);
                slots.groups += 1;
                return `(?<s${index}_${slots.groups}>\\d+)`;
            });
            return `${parts.join('')} `;
        } else if ('gap' in item) {
            return gaps ? `(?:\\S+ ){0,${GAP_WORDS}}` : '(?!)';
        }
        return `(?:${item.options.map((option) => sequenceRegex(option, gaps, slots)).join('|')})${item.optional ? '?' : ''}`;
    }).join('');
}


// The index of a list slot word ("{payee}"), or -1 if the word isn't one - a list slot must be a word of its own
function listIndex(slots, word) {
    const list = slots.lists.findIndex(({name}) => word.includes(`{${name}}`));
    if (list >= 0 && word !== `{${slots.lists[list].name}}`) {
        throw new Error(`The list slot "{${slots.lists[list].name}}" must be a word of its own, not "${word}"`);
    }
    return list;
}


// The index of a number slot ("{name:min-max}") in the slot list, added if new
function slotIndex(slots, text) {
    const [, name, min, max] = text.match(new RegExp(SLOT.source));
    if (Number(min) > Number(max) || Number(max) > MAX_SLOT) {
        throw new Error(`Bad slot range "${text}" (the most is ${MAX_SLOT})`);
    }
    let index = slots.list.findIndex((slot) => slot.name === name && slot.min === Number(min) && slot.max === Number(max));
    if (index < 0) {
        index = slots.list.length;
        slots.list.push({name, 'min': Number(min), 'max': Number(max)});
    }
    return index;
}


// A phrase's spoken-form words and their phones, as PicoVox says them - its numbers in words ("$200" is "two hundred
// dollars")
function label(text, pronouncer) {
    setPronouncer(pronouncer);
    const words = textToPhrases(speechText(text)).flatMap((phrase) => phrase.words);
    return {
        'text': words.map((word) => word.text.toLowerCase()).join(' '),
        'phones': words.map((word) => word.phones.map((phone) => phone.ph).join(' ')).join(' | ')
    };
}


// The expected phrases of a phrase pattern - its slots filled (a number slot with the sample numbers, and in a
// pattern's first phrase every number; a list slot with each value; a fixed value with nothing), split at their gaps
function expectedPhrases(pattern, words, lists) {
    const listValues = Object.fromEntries(
        lists.map(({name, patterns: values}) => [name, values.flatMap((value) => expandPhrase(value, words))])
    );
    const phrases = new Set();
    const fill = (phrase, first) => {
        const slot = /\{(\w+)(?::(\d+)-(\d+)|=([^}\s]+))?\}/.exec(phrase);
        if (slot === null) {
            for (const part of phrase.split('...')) {
                if (part.trim() !== '') {
                    phrases.add(part.trim());
                }
            }
            return;
        }
        let values;
        if (slot[4] !== undefined) {
            values = [''];
        } else if (Object.hasOwn(listValues, slot[1])) {
            values = listValues[slot[1]];
        } else {
            const [low, high] = [Number(slot[2]), Number(slot[3])];
            values = (first ? ALL_NUMBERS : SAMPLE_NUMBERS).filter((number) => number >= low && number <= high).map(String);
        }
        for (const [ix, value] of values.entries()) {
            fill(phrase.replace(slot[0], value).replace(/ +/g, ' ').trim(), first && ix === 0);
        }
    };
    for (const [ix, phrase] of expandPhrase(pattern, words).entries()) {
        fill(phrase, ix === 0);
    }
    return [...phrases];
}


// The command tree's schema. A type is "string", "id" (a string, not empty), {list: type}, {map: type} (an object's
// values), {listOrMap: type}, or an object's: {name, keys: {key: type}, required: [key]}.
const PATTERNS = {'list': 'string'};
const COMMAND = {
    'name': 'command',
    'keys': {'id': 'id', 'description': 'string', 'help': 'string', 'examples': PATTERNS, 'phrases': PATTERNS},
    'required': ['id']
};
COMMAND.keys.commands = {'list': COMMAND};
const ANSWER = {
    'name': 'answer', 'keys': {'id': 'id', 'description': 'string', 'examples': PATTERNS, 'phrases': PATTERNS}, 'required': ['id']
};
const QUESTION = {
    'name': 'question',
    'keys': {'id': 'id', 'description': 'string', 'help': 'string', 'answers': {'list': ANSWER}},
    'required': ['id', 'answers']
};
const TREE = {
    'name': 'command tree',
    'keys': {
        'site': 'string', 'words': {'map': 'string'}, 'lists': {'map': {'listOrMap': 'string'}}, 'prefixes': PATTERNS,
        'suffixes': PATTERNS, 'commands': {'list': COMMAND}, 'questions': {'list': QUESTION}
    },
    'required': ['commands']
};


// What a JSON value is - "a string", "a list", "an object", "null"
function valueKind(value) {
    if (value === null) {
        return 'null';
    }
    const kind = Array.isArray(value) ? 'list' : typeof value;
    return `${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind}`;
}


// Check a value against a schema type - where says where it is: 'The command tree', or 'Command "balance"' and the
// path within it ("phrases[0]")
function checkType(value, type, where, path = '') {
    const at = path === '' ? where : `${where}: ${path}`;
    const kind = valueKind(value);
    const fail = (expected) => {
        throw new Error(`${at} is ${kind}, not ${expected}`);
    };
    if (typeof type === 'string') {
        if (kind !== 'a string') {
            fail('a string');
        }
        if (type === 'id' && value === '') {
            throw new Error(`${at} is empty - an ID is a string, not empty`);
        }
    } else if ('list' in type || ('listOrMap' in type && kind === 'a list')) {
        if (kind !== 'a list') {
            fail('a list');
        }
        for (const [ix, item] of value.entries()) {
            checkType(item, type.list ?? type.listOrMap, where, `${path}[${ix}]`);
        }
    } else if ('map' in type || 'listOrMap' in type) {
        if (kind !== 'an object') {
            fail(type.map === undefined ? 'a list or an object' : 'an object');
        }
        for (const [key, item] of Object.entries(value)) {
            checkType(item, type.map ?? type.listOrMap, where, `${path}.${key}`.replace(/^\./, ''));
        }
    } else {
        // An object - a command's or question's errors are where it is by its ID
        const article = /^[aeiou]/.test(type.name) ? 'an' : 'a';
        if (kind !== 'an object') {
            fail(`${article} ${type.name}`);
        }
        const named = typeof value.id === 'string' && value.id !== '';
        const place = named ? `${type.name[0].toUpperCase()}${type.name.slice(1)} "${value.id}"` : at;
        for (const key of Object.keys(value)) {
            if (!Object.hasOwn(type.keys, key)) {
                const keys = Object.keys(type.keys);
                const known = `${keys.slice(0, -1).join(', ')}, and ${keys.at(-1)}`;
                throw new Error(`${place} has the unknown key "${key}" - ${article} ${type.name} has ${known}`);
            }
        }
        for (const key of type.required) {
            if (!(key in value)) {
                throw new Error(`${place} has no "${key}"`);
            }
        }
        for (const [key, item] of Object.entries(value)) {
            checkType(item, type.keys[key], named ? place : where, named ? key : `${path}.${key}`.replace(/^\./, ''));
        }
    }
}


// Compile a command tree
export function compileCommands(tree) {
    checkType(tree, TREE, 'The command tree');
    const words = tree.words ?? {};
    const lists = Object.entries(tree.lists ?? {}).map(([name, values]) => {
        const entries = Array.isArray(values) ? values.map((value) => [value, value]) : Object.entries(values);
        for (const [value, pattern] of entries) {
            if (/[{}]/.test(pattern) || /\s|[{}]/.test(value)) {
                throw new Error(`The list "${name}"'s value "${value}" ("${pattern}") - a value is a word, its pattern words, not slots`);
            }
        }
        return {name, 'values': entries.map(([value]) => value), 'patterns': entries.map(([, pattern]) => pattern)};
    });

    const commands = [];
    const help = {};
    const questionIds = new Set(tree.questions?.map((question) => question.id));
    const addCommands = (nodes, parent, answer = false) => {
        for (const node of nodes) {
            if (commands.some((command) => command.id === node.id) || questionIds.has(node.id)) {
                throw new Error(`Duplicate command or question ID "${node.id}"`);
            }
            if (node.help !== undefined) {
                help[node.id] = node.help;
            }
            const patterns = [...(node.examples ?? []), ...(node.phrases ?? [])];
            if (patterns.length === 0 && (node.commands ?? []).length === 0) {
                throw new Error(`Command "${node.id}" has no examples or phrases`);
            }
            commands.push({'id': node.id, parent, 'examples': node.examples ?? [], patterns, answer});
            addCommands(node.commands ?? [], node.id, answer);
        }
    };
    addCommands(tree.commands, null);

    // Questions - each question's answers are commands under it, active while the page asks it (voice.ask)
    const asked = new Set();
    for (const question of tree.questions ?? []) {
        if (asked.has(question.id)) {
            throw new Error(`Duplicate command or question ID "${question.id}"`);
        }
        asked.add(question.id);
        if (question.answers.length === 0) {
            throw new Error(`Question "${question.id}" has no answers`);
        }
        if (question.help !== undefined) {
            help[question.id] = question.help;
        }
        addCommands(question.answers, question.id, true);
    }

    // A slot is a list's, or a number slot with its range - not a misspelled list name, a number from anything
    const allPatterns = [...(tree.prefixes ?? []), ...(tree.suffixes ?? []), ...commands.flatMap((command) => command.patterns)];
    for (const pattern of [...Object.values(words), ...allPatterns]) {
        for (const [slot, name, range] of pattern.matchAll(/\{(\w+)(:\d+-\d+)?\}/g)) {
            if (range === undefined && !lists.some((list) => list.name === name)) {
                throw new Error(`The slot "${slot}" in "${pattern}" isn't a list's - a number slot has a range: {${name}:min-max}`);
            }
        }
    }

    // Whether two commands are ever active together - two answers, of the same question; an answer and a command, always
    // (a question can be asked anywhere); two commands, when one's parent is the other's or above it (or either's is null)
    const byId = new Map(commands.map((command) => [command.id, command]));
    const above = (id) => {
        const ids = new Set([null]);
        for (let ancestor = id; ancestor !== null; ancestor = byId.get(ancestor).parent) {
            ids.add(ancestor);
        }
        return ids;
    };
    const together = (one, two) => {
        if (one.answer || two.answer) {
            return !one.answer || !two.answer || one.parent === two.parent;
        }
        return above(one.parent).has(two.parent) || above(two.parent).has(one.parent);
    };

    // Each command's phrases (without gaps), with the optional prefixes and suffixes - a phrase is one command's of those
    // active together
    const withoutGaps = (patterns) => patterns.flatMap((pattern) => expandPhrase(pattern, words))
        .filter((phrase) => !phrase.split(' ').includes('...'));
    const prefixes = ['', ...withoutGaps(tree.prefixes ?? [])];
    const suffixes = ['', ...withoutGaps(tree.suffixes ?? [])];
    const owners = new Map();
    for (const command of commands) {
        for (const phrase of withoutGaps(command.patterns).map(spokenWords)) {
            if (phrase === '') {
                throw new Error(`Command "${command.id}" has a phrase with no words`);
            }

            // A number in words is matched word by word ("twenty five" as "20 5"), but heard as one (25)
            for (const run of phrase.split(/\S*\{[^}]*\}\S*/)) {
                if (normalizeText(run) !== run.split(' ').map(normalizeText).filter((word) => word !== '').join(' ')) {
                    throw new Error(`Phrase "${phrase}" has a number in words - write it in digits ("${normalizeText(run)}")`);
                }
            }
            for (const prefix of command.answer ? [''] : prefixes) {
                for (const suffix of command.answer ? [''] : suffixes) {
                    const text = `${prefix} ${phrase} ${suffix}`.trim();
                    const key = text.includes('{') ? text.toLowerCase() : normalizeText(text);
                    const keyOwners = owners.get(key) ?? new Set();
                    const owner = [...keyOwners].find((id) => id !== command.id && together(byId.get(id), command));
                    if (owner !== undefined) {
                        throw new Error(`Phrase "${text}" is in commands "${owner}" and "${command.id}"`);
                    }
                    owners.set(key, keyOwners.add(command.id));
                }
            }
        }
    }
    const slots = {'list': [], lists, words, 'groups': 0};

    // The expected phrases - the commands', the prefixes and suffixes, and the filler sounds - each with its weight: a
    // group's patterns (a command's) count the same, and each pattern's phrases the same - a group's weights sum to one. A
    // command isn't said more often for having more phrases: counted by the phrase, three of four phrases began with a
    // transfer's words (its numbers and payees - thousands of phrases), and "help" was one of forty thousand.
    const labels = new Map();
    const labelOf = (source) => labels.get(source) ??
        labels.set(source, {'text': label(source, pronounceFirst).text, source}).get(source);
    const unique = (phrases) => [...new Map(phrases.map((phrase) => [phrase.text, phrase])).values()];
    const group = (patterns) => patterns.flatMap((pattern) => {
        const phrases = unique(expectedPhrases(pattern, words, lists).map(labelOf));
        return phrases.map((phrase) => [phrase, 1 / (patterns.length * phrases.length)]);
    });
    const commandPhrases = commands.filter((command) => !command.answer).flatMap((command) => group(command.patterns));
    const answerPhrases = commands.filter((command) => command.answer).flatMap((command) => group(command.patterns));
    const prefixPhrases = group(tree.prefixes ?? []);
    const suffixPhrases = group(tree.suffixes ?? []);
    const expected = [...commandPhrases, ...answerPhrases, ...prefixPhrases, ...suffixPhrases, ...group(FILLERS)];

    // ... as PicoHear's phrase model: each word's phones - the first phrase's with the word, where its context chooses its
    // reading (only those phrases': choosing every phrase's readings was most of the compiler's time) - and how often each
    // word follows another - by the phrases' weights
    const inContext = [];
    const known = new Set();
    for (const {text, source} of unique(expected.map(([phrase]) => phrase))) {
        const phraseWords = text.split(' ');
        if (!phraseWords.every((word) => known.has(word))) {
            inContext.push(label(source, pronounce));
            phraseWords.forEach((word) => known.add(word));
        }
    }
    const expect = phraseModel(inContext);
    const counts = new Map();
    const add = (key, weight) => counts.set(key, (counts.get(key) ?? 0) + weight);
    for (const [{text}, weight] of expected) {
        const path = ['', ...text.split(' '), ''];
        for (let ix = 1; ix < path.length; ix++) {
            add(`${path[ix - 1]} ${path[ix]}`, weight);
        }
    }

    // ... with the phrases joined: after a prefix, a command phrase (each first word as often as command phrases start
    // with it); after a command phrase, a suffix (SUFFIX_RATE as often as the phrase ends) - "can you transfer ...",
    // "help please". Answers take neither.
    const join = (before, after, rate) => {
        const firsts = wordCounts(after, 0);
        const total = after.reduce((sum, [, weight]) => sum + weight, 0);
        for (const [last, ends] of wordCounts(before, -1)) {
            for (const [first, starts] of firsts) {
                add(`${last} ${first}`, ends * rate * starts / total);
            }
        }
    };
    join(prefixPhrases, commandPhrases, 1);
    join(commandPhrases, suffixPhrases, SUFFIX_RATE);
    expect.pairs = [...counts].map(([key, count]) => [...key.split(' '), Number(count.toPrecision(3))]);

    // ... and how often each word follows two others - in each phrase, and across the joins: a phrase's last two words
    // and the next phrase's first, and its last word and the next phrase's first two (a one-word phrase's second is its
    // end, or after a prefix, a suffix's first word as often as the pairs have it)
    const tripleCounts = new Map();
    const add3 = (key, weight) => tripleCounts.set(key, (tripleCounts.get(key) ?? 0) + weight);
    for (const [{text}, weight] of expected) {
        const path = ['', ...text.split(' '), ''];
        for (let ix = 2; ix < path.length; ix++) {
            add3(`${path[ix - 2]} ${path[ix - 1]} ${path[ix]}`, weight);
        }
    }
    const edges = (phrases, take) => {
        const edgeCounts = new Map();
        for (const [{text}, weight] of phrases) {
            const key = take(['', ...text.split(' '), '']);
            edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + weight);
        }
        return edgeCounts;
    };
    const join3 = (before, after, rate, next) => {
        const total = after.reduce((sum, [, weight]) => sum + weight, 0);
        const firsts = edges(after, (path) => path[1]);
        for (const [lastTwo, ends] of edges(before, (path) => `${path.at(-3)} ${path.at(-2)}`)) {
            for (const [first, starts] of firsts) {
                add3(`${lastTwo} ${first}`, ends * rate * starts / total);
            }
        }
        const firstTwos = edges(after, (path) => `${path[1]} ${path[2]}`);
        for (const [last, ends] of edges(before, (path) => path.at(-2))) {
            for (const [firstTwo, starts] of firstTwos) {
                for (const [word, share] of firstTwo.endsWith(' ') ? next : [['', 1]]) {
                    add3(`${last} ${firstTwo}${firstTwo.endsWith(' ') ? word : ''}`, ends * rate * starts * share / total);
                }
            }
        }
    };
    const suffixTotal = suffixPhrases.reduce((sum, [, weight]) => sum + weight, 0);
    const afterCommand = [
        ['', 1], ...[...wordCounts(suffixPhrases, 0)].map(([word, starts]) => [word, SUFFIX_RATE * starts / suffixTotal])
    ];
    join3(prefixPhrases, commandPhrases, 1, afterCommand);
    join3(commandPhrases, suffixPhrases, SUFFIX_RATE, [['', 1]]);
    expect.triples = phraseTriples(expect.pairs, [...tripleCounts].map(([key, count]) => [...key.split(' '), count]));

    // The text patterns - each command's regular expressions for normalized transcripts, exact and with gaps. The patterns
    // with the most slots come first: when two give the same words ("to savings" and "to {payee}"), the first match has
    // the most values.
    const slotCount = (regex) => new Set([...regex.matchAll(/\(\?<([sl]\d+)/g)].map((match) => match[1])).size;
    const alternation = (patterns, gaps) => patterns.map((pattern) => sequenceRegex(parsePattern(pattern, words), gaps, slots))
        .map((regex, index) => ({regex, index, 'count': slotCount(regex)}))
        .sort((one, two) => two.count - one.count || one.index - two.index)
        .map(({regex}) => regex).join('|');
    const prefixRegex = (tree.prefixes ?? []).length > 0 ? `(?:${alternation(tree.prefixes, false)})?` : '';
    const suffixRegex = (tree.suffixes ?? []).length > 0 ? `(?:${alternation(tree.suffixes, false)})?` : '';
    const textRegex = (patterns, gaps, answer) =>
        (answer ? `^(?:${alternation(patterns, gaps)})$` : `^${prefixRegex}(?:${alternation(patterns, gaps)})${suffixRegex}$`);

    const compiled = {
        'format': COMMANDS_FORMAT,
        'commands': commands.map(({id, parent, examples, patterns, answer}) => {
            const exact = patterns.length > 0 ? textRegex(patterns, false, answer) : '(?!)';
            const loose = patterns.length > 0 ? textRegex(patterns, true, answer) : exact;
            return {
                id,
                parent,
                ...(/\(\?<[sl]/.test(exact) ? {'slots': true} : {}),
                'examples': (examples.length > 0 ? examples.map((example) => expandPhrase(example, words)[0])
                    : patterns.map((pattern) => withoutGaps([pattern])[0]).filter((phrase) => phrase !== undefined))
                    .map((example) => spokenWords(example).replace(SLOT, (slot, name) => `<${name}>`)),
                exact,
                ...(loose === exact ? {} : {loose})
            };
        }),
        help,
        'phrases': owners.size,
        'slots': slots.list,
        'lists': lists.map(({name, values}) => ({name, values})),
        expect
    };

    // A command's phrase that another's slots match too ("pay mom" and "pay {payee}"), active together - neither would act
    const chooser = new CommandChooser(compiled);
    const slotted = compiled.commands.flatMap((command, ix) => (command.slots ? [ix] : []));
    for (const [text, keyOwners] of owners) {
        for (const ix of text.includes('{') ? [] : slotted) {
            const {id} = compiled.commands[ix];
            const owner = [...keyOwners].find((ownerId) => ownerId !== id && together(byId.get(ownerId), byId.get(id)));
            if (owner !== undefined && chooser.patterns[ix].exact.test(`${text} `) && chooser.slotValues(ix, text, 'exact') !== null) {
                throw new Error(`Phrase "${text}" is in command "${owner}", and command "${id}" matches it`);
            }
        }
    }
    return compiled;
}


// Compile a command tree file (JSON) into a module file - returns a summary
export function writeCommands(commandsPath, outPath) {
    const compiled = compileCommands(JSON.parse(readFileSync(commandsPath, 'utf8')));
    const source = `// Generated by voice-commands-compile from ${basename(commandsPath)} - do not edit\n` +
        `export default ${JSON.stringify(compiled)};\n`;
    writeFileSync(outPath, source);
    return `${compiled.commands.length} commands, ${compiled.phrases} phrases, ` +
        `${Object.keys(compiled.expect.words).length} expected words and ${compiled.expect.pairs.length} word pairs, ` +
        `${(source.length / 1024).toFixed(0)} KB`;
}


// voice-commands-compile <commands.json> <out.js> (the bin's path is a link - npm's)
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [commandsPath, outPath] = process.argv.slice(2);
    if (outPath === undefined) {
        console.error('usage: voice-commands-compile <commands.json> <out.js>');
        process.exitCode = 2;
    } else {
        try {
            console.log(writeCommands(commandsPath, outPath));
        } catch (error) {
            console.error(`voice-commands-compile: ${error.message}`);
            process.exitCode = 1;
        }
    }
}
