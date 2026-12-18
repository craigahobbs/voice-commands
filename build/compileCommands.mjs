// Compile a site's command tree (JSON) into a JavaScript module the voice worker loads.
//
// usage: node build/compileCommands.mjs <commands.json> <tokenizer.json> <out.js>
//
// Each command's examples and phrase patterns are expanded and tokenized into a token graph that the decoder walks to
// score every command against the audio at once, and into regular expressions that match the transcript (the text
// fallback). Phrase pattern syntax:
//
//   [words]     optional
//   (a | b)     a choice
//   <name>      a named word group, from the tree's "words" - "<show> my balance"
//   ...         a gap of up to three words - text matching only ("... help ..."); phrases with a gap are left out of
//               the token graph
//   {name:a-b}  a number slot from a to b (default 0-1000), in digits or words as the model writes them (words up to
//               1000) - "bet {amount:1-500}", "${amount}" (digits only); the choice has the value ({amount: 50})
//   {list}      a list slot - one of the list's values, a word of its own - "transfer to {payee}"; the choice has
//               the value ({payee: "Mom"})
//   {list=V}    a fixed value - no words, but the choice has the list's value V: "save <amount> {payee=Savings}"
//
// The tree: {words: {name: pattern}, lists: {name: {value: pattern} or [value]}, prefixes: [pattern], suffixes:
// [pattern], commands: [{id, description, examples: [pattern], phrases: [pattern], commands: [...]}], questions: [{id,
// description, answers: [{id, description, examples, phrases}]}]}. Prefixes and suffixes are optional around every
// command phrase ("please", "for me") - but not answers, which are replies ("yes please" is an answer's phrase).
import {readFileSync, writeFileSync} from 'node:fs';
import {normalizeText} from '../lib/chooser.js';


// The longest gap, in words
const GAP_WORDS = 3;

// A number slot in a word - {name} or {name:min-max}
const SLOT = /\{(\w+)(?::(\d+)-(\d+))?\}/g;

// A fixed list value - {list=value}
const FIXED = /^\{(\w+)=([^}\s]+)\}$/;
const spokenWords = (phrase) => phrase.split(' ').filter((word) => !FIXED.test(word)).join(' ');
const MAX_SLOT = 1000000;
const MAX_WORDS = 1000;
const LIST_TOKEN = -1000000;


// A number's English word forms - "twenty five", "twenty-five", "one hundred and five", "a hundred"
export function numberWords(number) {
    const units = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
        'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
    const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
    const belowHundred = (value) => {
        if (value < 20) {
            return [units[value]];
        }
        const unit = value % 10;
        return unit === 0 ? [tens[Math.floor(value / 10)]] : [`${tens[Math.floor(value / 10)]} ${units[unit]}`, `${tens[Math.floor(value / 10)]}-${units[unit]}`];
    };
    if (number < 100) {
        return belowHundred(number);
    }
    if (number === 1000) {
        return ['one thousand', 'a thousand'];
    }
    const hundreds = [`${units[Math.floor(number / 100)]} hundred`, ...(number < 200 ? ['a hundred'] : [])];
    const rest = number % 100;
    return hundreds.flatMap((hundred) => (rest === 0 ? [hundred] : belowHundred(rest).flatMap((words) => [`${hundred} ${words}`, `${hundred} and ${words}`])));
}


// Parse a phrase pattern into a sequence of items: {word}, {gap}, or {options: [sequence], optional}
export function parsePattern(pattern, words = {}, depth = 0) {
    if (depth > 10) {
        throw new Error(`Word groups nest too deeply in "${pattern}"`);
    }
    const symbols = pattern.match(/\.\.\.|<[^>]*>|[[\]()|]|[^\s[\]()|<>]+/g) ?? [];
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
            } else if (symbol.startsWith('<')) {
                const name = symbol.slice(1, -1);
                if (!(name in words)) {
                    throw new Error(`Unknown word group "${name}" in phrase "${pattern}"`);
                }
                sequence.push({'options': [parsePattern(words[name], words, depth + 1)], 'optional': false});
            } else {
                sequence.push({'word': symbol});
            }
        }
        return sequence;
    };
    const sequence = parseSequence();
    if (pos !== symbols.length) {
        throw new Error(`Unexpected "${symbols[pos]}" in phrase "${pattern}"`);
    }
    return sequence;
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
    return [...new Set(expandSequence(parsePattern(pattern, words)).map((phrase) => phrase.join(' ')).filter((phrase) => phrase !== ''))];
}


// A parsed pattern's regular expression source, for normalized text with a space after each word. Without gaps, a
// gap never matches. A slot is a named group of digits - "s<slot index>_<count>".
function sequenceRegex(sequence, gaps, slots) {
    const literal = (text) => normalizeText(text).split(' ').filter((word) => word !== '').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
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
                slots.groups = (slots.groups ?? 0) + 1;
                return `(?<l${list}v${value}_${slots.groups}>)`;
            }
            const list = listIndex(slots, item.word);
            if (list >= 0) {
                // A list slot - a named group for each value
                return `(?:${slots.lists[list].patterns.map((pattern, value) => {
                    slots.groups = (slots.groups ?? 0) + 1;
                    return `(?<l${list}v${value}_${slots.groups}>${sequenceRegex(parsePattern(pattern, slots.words), false, slots)})`;
                }).join('|')})`;
            }
            const parts = item.word.split(/(\{[^}]*\})/).map((part) => {
                if (!part.startsWith('{')) {
                    return literal(part).join(' ');
                }
                const index = slotIndex(slots, part);
                slots.groups = (slots.groups ?? 0) + 1;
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
    const [, name, min = '0', max = '1000'] = text.match(new RegExp(SLOT.source));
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


// A slot placeholder token (negative) - the slot index, and whether the slot starts a word (digits or words) or is
// attached to text before it ("${amount}" - digits)
const placeholder = (index, wordStart) => -1 - (2 * index + (wordStart ? 1 : 0));


// A SentencePiece-style BPE tokenizer (Hugging Face tokenizer.json with byte fallback). No token spans two words
// (only runs of spaces merge across a word start), so words are tokenized one at a time, and cached.
export class Tokenizer {
    constructor(tokenizerJSON) {
        this.vocab = new Map(Object.entries(tokenizerJSON.model.vocab));
        this.ranks = new Map(tokenizerJSON.model.merges.map((merge, rank) => [Array.isArray(merge) ? merge.join(' ') : merge, rank]));
        this.words = new Map();
    }

    // Tokenize text - a slot ("{name}") in a word is the placeholder token from slotToken(slotText, wordStart)
    encode(text, slotToken = null) {
        return text.split(' ').flatMap((word) => {
            if (word.includes('{') && slotToken !== null) {
                const whole = word.match(/^\{[^}]*\}$/) !== null ? slotToken(word, true) : null;
                if (whole !== null && whole <= LIST_TOKEN) {
                    return [whole];
                }
                return word.split(/(\{[^}]*\})/).flatMap((part, ix, parts) => {
                    if (part.startsWith('{')) {
                        return [slotToken(part, ix === 1 && parts[0] === '')];
                    }
                    if (part === '') {
                        return [];
                    }
                    return ix === 0 ? this.encodeWord(`\u2581${part}`) : this.encodeWord(part);
                });
            }
            if (!this.words.has(word)) {
                this.words.set(word, this.encodeWord(`\u2581${word}`));
            }
            return this.words.get(word);
        });
    }

    encodeWord(word) {
        const symbols = Array.from(word);
        for (;;) {
            let best = -1;
            let bestRank = Infinity;
            for (let ix = 0; ix < symbols.length - 1; ix++) {
                const rank = this.ranks.get(`${symbols[ix]} ${symbols[ix + 1]}`);
                if (rank !== undefined && rank < bestRank) {
                    best = ix;
                    bestRank = rank;
                }
            }
            if (best < 0) {
                break;
            }
            symbols.splice(best, 2, symbols[best] + symbols[best + 1]);
        }
        return symbols.flatMap((symbol) => (
            this.vocab.has(symbol) ? [this.vocab.get(symbol)]
                : [...new TextEncoder().encode(symbol)].map((byte) => this.vocab.get(`<0x${byte.toString(16).toUpperCase().padStart(2, '0')}>`))
        ));
    }
}


// Build the smallest token graph of token sequences - a trie whose identical endings are merged (Daciuk et al.'s
// incremental construction from sorted sequences). Returns nodes in an order where parents come before children.
export function buildGraph(sequences, startToken) {
    sequences.sort((first, second) => {
        for (let ix = 0; ix < Math.min(first.tokens.length, second.tokens.length); ix++) {
            if (first.tokens[ix] !== second.tokens[ix]) {
                return first.tokens[ix] - second.tokens[ix];
            }
        }
        return first.tokens.length - second.tokens.length;
    });
    const nodes = [{'token': startToken, 'end': -1, 'children': new Map()}];
    const register = new Map();
    const path = [0];
    const minimize = (depth) => {
        while (path.length - 1 > depth) {
            const id = path.pop();
            const node = nodes[id];
            const key = `${node.token}:${node.end}:${[...node.children.values()].join(',')}`;
            const existing = register.get(key);
            if (existing === undefined) {
                register.set(key, id);
            } else {
                nodes[path.at(-1)].children.set(node.token, existing);
                nodes[id] = null;
            }
        }
    };
    let previous = [];
    for (const {tokens, command} of sequences) {
        let common = 0;
        while (common < tokens.length && common < previous.length && tokens[common] === previous[common]) {
            common++;
        }
        minimize(common);
        for (let ix = common; ix < tokens.length; ix++) {
            nodes[path.at(-1)].children.set(tokens[ix], nodes.length);
            path.push(nodes.length);
            nodes.push({'token': tokens[ix], 'end': -1, 'children': new Map()});
        }
        const last = nodes[path.at(-1)];
        if (last.end >= 0 && last.end !== command) {
            throw new Error(`A phrase is in two commands (${last.end} and ${command})`);
        }
        last.end = command;
        previous = tokens;
    }
    minimize(0);
    return orderGraph(nodes.map((node) => node?.token), nodes.map((node) => node?.end), nodes.map((node) => (node === null ? [] : [...node.children.values()])));
}


// Number a graph's nodes reachable from the root so parents come before children (reverse post-order)
function orderGraph(tokens, ends, children) {
    const order = [];
    const visited = new Set();
    const visit = (id) => {
        if (!visited.has(id)) {
            visited.add(id);
            for (const child of children[id]) {
                visit(child);
            }
            order.push(id);
        }
    };
    visit(0);
    order.reverse();
    const index = new Map(order.map((id, ix) => [id, ix]));
    return {
        'tokens': order.map((id) => tokens[id]),
        'ends': order.map((id) => ends[id]),
        'children': order.map((id) => children[id].map((child) => index.get(child)))
    };
}


// Replace each slot placeholder node with a copy of its slot's graph - a number range's (digits, and words when the slot
// starts a word) or a list's values - whose ends continue as the placeholder did
function spliceSlots(graph, slots, lists, words, tokenizer) {
    const digitTokens = [...'0123456789'].map((digit) => tokenizer.vocab.get(digit));
    const space = tokenizer.vocab.get('\u2581');
    const numberGraphs = new Map();
    const numberGraph = (token) => {
        if (!numberGraphs.has(token) && token <= LIST_TOKEN) {
            const {patterns} = lists[LIST_TOKEN - token];
            const sequences = patterns.flatMap((pattern) => expandPhrase(pattern, words)).map((phrase) => ({'tokens': tokenizer.encode(phrase), 'command': 0}));
            numberGraphs.set(token, buildGraph(sequences, -1));
        } else if (!numberGraphs.has(token)) {
            const index = Math.floor((-token - 1) / 2);
            const wordStart = (-token - 1) % 2 === 1;
            const {min, max} = slots[index];
            const sequences = [];
            for (let number = min; number <= max; number++) {
                const digits = [...String(number)].map((digit) => digitTokens[digit]);
                sequences.push({'tokens': wordStart ? [space, ...digits] : digits, 'command': 0});
                if (wordStart && number <= MAX_WORDS) {
                    for (const words of numberWords(number)) {
                        sequences.push({'tokens': tokenizer.encode(words), 'command': 0});
                    }
                }
            }
            numberGraphs.set(token, buildGraph(sequences, -1));
        }
        return numberGraphs.get(token);
    };
    const tokens = [...graph.tokens];
    const ends = [...graph.ends];
    const children = graph.children.map((list) => [...list]);
    const firstDigits = new Map();
    for (let node = 0; node < graph.tokens.length; node++) {
        if (graph.tokens[node] < 0) {
            const number = numberGraph(graph.tokens[node]);
            const base = tokens.length - 1;
            for (let ix = 1; ix < number.tokens.length; ix++) {
                const isEnd = number.ends[ix] >= 0;
                tokens.push(number.tokens[ix]);
                ends.push(isEnd ? graph.ends[node] : -1);
                children.push([...number.children[ix].map((child) => base + child), ...(isEnd ? graph.children[node] : [])]);
            }
            firstDigits.set(node, number.children[0].map((child) => base + child));
        }
    }
    for (const list of children) {
        list.splice(0, list.length, ...list.flatMap((child) => firstDigits.get(child) ?? [child]));
    }
    return orderGraph(tokens, ends, children);
}


// Merge sibling nodes with the same token, so each node's children have different tokens - splicing can give a node two
// children with one token ("pay my rent" and "pay {payee}", whose values include "my mom"), and the chooser follows one
// child per token. A merged node is the set of nodes it replaces; it ends a phrase if any of them does.
function determinize({tokens, ends, children}, commands) {
    const out = {'tokens': [], 'ends': [], 'children': []};
    const ids = new Map();
    const build = (nodes) => {
        const key = nodes.join(',');
        if (!ids.has(key)) {
            const id = out.tokens.length;
            ids.set(key, id);
            const nodeEnds = [...new Set(nodes.map((node) => ends[node]).filter((end) => end >= 0))];
            if (nodeEnds.length > 1) {
                throw new Error(`A phrase is in commands "${nodeEnds.map((end) => commands[end].id).join('" and "')}"`);
            }
            out.tokens.push(tokens[nodes[0]]);
            out.ends.push(nodeEnds[0] ?? -1);
            out.children.push([]);
            const byToken = new Map();
            for (const node of nodes) {
                for (const child of children[node]) {
                    byToken.set(tokens[child], [...new Set([...(byToken.get(tokens[child]) ?? []), child])]);
                }
            }
            out.children[id] = [...byToken.values()].map((group) => build(group.sort((one, two) => one - two)));
        }
        return ids.get(key);
    };
    build([0]);
    return orderGraph(out.tokens, out.ends, out.children);
}


// Compile a command tree
export function compileCommands(tree, tokenizer, startToken) {
    const words = tree.words ?? {};
    const commands = [];
    const addCommands = (nodes, parent, answer = false) => {
        for (const node of nodes) {
            if (commands.some((command) => command.id === node.id)) {
                throw new Error(`Duplicate command ID "${node.id}"`);
            }
            const patterns = [...(node.examples ?? []), ...(node.phrases ?? [])];
            if (patterns.length === 0) {
                throw new Error(`Command "${node.id}" has no examples or phrases`);
            }
            commands.push({'id': node.id, parent, 'examples': node.examples ?? [], patterns, answer});
            addCommands(node.commands ?? [], node.id, answer);
        }
    };
    addCommands(tree.commands, null);

    // Questions - each question's answers are commands under it, active while the page asks it (voice.ask)
    for (const question of tree.questions ?? []) {
        if (commands.some((command) => command.id === question.id)) {
            throw new Error(`Duplicate command or question ID "${question.id}"`);
        }
        if ((question.answers ?? []).length === 0) {
            throw new Error(`Question "${question.id}" has no answers`);
        }
        addCommands(question.answers, question.id, true);
    }

    // The token graph - each command's phrases (without gaps), with the optional prefixes and suffixes, in sentence
    // case and title case
    const withoutGaps = (patterns) => patterns.flatMap((pattern) => expandPhrase(pattern, words)).filter((phrase) => !phrase.split(' ').includes('...'));
    const prefixes = ['', ...withoutGaps(tree.prefixes ?? [])];
    const suffixes = ['', ...withoutGaps(tree.suffixes ?? [])];
    const owners = new Map();
    const sequences = [];
    const lists = Object.entries(tree.lists ?? {}).map(([name, values]) => {
        const entries = Array.isArray(values) ? values.map((value) => [value, value]) : Object.entries(values);
        return {name, 'values': entries.map(([value]) => value), 'patterns': entries.map(([, pattern]) => pattern)};
    });
    const slots = {'list': [], lists, words};
    const slotToken = (text, wordStart) => {
        const list = listIndex(slots, text);
        return list >= 0 ? LIST_TOKEN - list : placeholder(slotIndex(slots, text), wordStart);
    };
    for (const [commandIndex, command] of commands.entries()) {
        for (const phrase of withoutGaps(command.patterns).map(spokenWords)) {
            if (phrase === '') {
                throw new Error(`Command "${command.id}" has a phrase with no words`);
            }
            for (const prefix of command.answer ? [''] : prefixes) {
                for (const suffix of command.answer ? [''] : suffixes) {
                    const text = `${prefix} ${phrase} ${suffix}`.trim();
                    const key = text.toLowerCase();
                    if (owners.has(key)) {
                        if (owners.get(key) !== command.id) {
                            throw new Error(`Phrase "${text}" is in commands "${owners.get(key)}" and "${command.id}"`);
                        }
                        continue;
                    }
                    owners.set(key, command.id);
                    const sentenceCase = text[0].toUpperCase() + text.slice(1);
                    const titleCase = text.replace(/(^|\s)(\S)/g, (match, space, char) => space + char.toUpperCase());
                    for (const variant of new Set([sentenceCase, titleCase])) {
                        sequences.push({'tokens': tokenizer.encode(variant, slotToken), 'command': commandIndex});
                    }
                }
            }
        }
    }
    const graph = determinize(spliceSlots(buildGraph(sequences, startToken), slots.list, lists, words, tokenizer), commands);

    // The other-case forms of each graph token ("▁History" for "▁history")
    const byLower = new Map();
    for (const [piece, id] of tokenizer.vocab) {
        const lower = piece.toLowerCase();
        byLower.set(lower, [...(byLower.get(lower) ?? []), id]);
    }
    const pieces = new Map([...tokenizer.vocab].map(([piece, id]) => [id, piece]));
    const alternatives = {};
    for (const token of new Set(graph.tokens.slice(1))) {
        const others = byLower.get(pieces.get(token).toLowerCase()).filter((id) => id !== token);
        if (others.length > 0) {
            alternatives[token] = others;
        }
    }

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

    return {
        'commands': commands.map(({id, parent, examples, patterns, answer}) => {
            const exact = textRegex(patterns, false, answer);
            const loose = textRegex(patterns, true, answer);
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
        'phrases': owners.size,
        'slots': slots.list,
        'lists': lists.map(({name, values}) => ({name, values})),
        graph,
        alternatives,
        'endTokens': ['.', '?', '!'].map((piece) => tokenizer.vocab.get(piece)),
        'commaToken': tokenizer.vocab.get(',')
    };
}


if (process.argv[1] === new URL(import.meta.url).pathname) {
    const [commandsPath, tokenizerPath, outPath] = process.argv.slice(2);
    const tree = JSON.parse(readFileSync(commandsPath, 'utf8'));
    const tokenizer = new Tokenizer(JSON.parse(readFileSync(tokenizerPath, 'utf8')));
    const compiled = compileCommands(tree, tokenizer, 1);
    const source = `// Generated by build/compileCommands.mjs from ${commandsPath.split('/').pop()} - do not edit\nexport default ${JSON.stringify(compiled)};\n`;
    writeFileSync(outPath, source);
    console.log(`${compiled.commands.length} commands, ${compiled.phrases} phrases, ${compiled.graph.tokens.length} graph nodes, ` +
        `${(source.length / 1024).toFixed(0)} KB`);
}
