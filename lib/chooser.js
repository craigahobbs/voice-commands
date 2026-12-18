// Score every command of a compiled command tree against an utterance, and match transcripts to commands.
//
// The decoder walks the command token graph from its root. At each node, the model's next-token probabilities
// split the node's probability among its child tokens, the end of a phrase (the end token or final punctuation),
// and everything else. A command's probability is the sum over its phrases' ends; "none" is everything else (speech
// that leaves the tree) plus the small branches that are pruned. A command prior ("boost") then weighs commands
// against "none" - the model's language prior expects any sentence, but a listening page expects commands. The
// probabilities sum to one.
//
// The text fallback matches what the model heard (the transcript) to each command's regular expressions - exact
// phrases first, then phrases with gaps ("... help ...") - for phrasings the token graph doesn't have.
//
// Commands with slots - numbers ("bet {amount}") and lists ("to {payee}") - have values: from the audio, the most likely
// path's; from text, the matched ones.


// Normalize text for matching - lowercase words, apostrophes kept, numbers in digits ("twenty five" is "25"),
// separated by single spaces
// A filler sound - "hmm", "huh", "um", "uh huh" - not a command, however the audio scores it
const FILLER = /^(?:h?m+|m*hm+|uh+|um+|huh|ah+|oh+|er+m?)(?: (?:h?m+|m*hm+|uh+|um+|huh|ah+|oh+|er+m?))*$/;
export function isFiller(text) {
    return FILLER.test(normalizeText(text));
}


export function normalizeText(text) {
    const words = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[^a-z0-9']+/g, ' ').trim().split(' ');
    const result = [];
    for (let ix = 0; ix < words.length;) {
        // A run of number words - "a" only before "hundred" or "thousand", "and" only within a number
        let total = 0;
        let current = 0;
        let end = ix;
        for (let jx = ix; jx < words.length; jx++) {
            const word = words[jx];
            const next = words[jx + 1];
            if (word in NUMBER_WORDS) {
                current += NUMBER_WORDS[word];
            } else if (word === 'hundred' && jx > ix) {
                current = (current || 1) * 100;
            } else if (word === 'thousand' && jx > ix) {
                total += (current || 1) * 1000;
                current = 0;
            } else if (word === 'a' && jx === ix && (next === 'hundred' || next === 'thousand')) {
                current = 1;
            } else if (!(word === 'and' && jx > ix && next in NUMBER_WORDS)) {
                break;
            }
            end = jx + 1;
        }
        if (end > ix) {
            result.push(String(total + current));
            ix = end;
        } else {
            result.push(words[ix++]);
        }
    }
    return result.join(' ');
}


// Take the page's own words - heard through the microphone while it spoke - out of a transcript: {text, parts, echo},
// the rest, its runs of words between the page's, and the words taken out (normalized text; echo is null if none). Its
// words are the transcript's words in common with what it said (a longest common subsequence of similar words - the
// model mishears "signed" as "sign") in runs of two or more - or all of them, if every word is in common: "shall I send
// it yes" is "yes", but a lone "to" in "to my mom" is the user's.
export function removeEcho(text, said) {
    const heard = normalizeText(text).split(' ').filter((word) => word !== '');
    const words = normalizeText(said).split(' ');
    const common = Array.from({'length': heard.length + 1}, () => new Array(words.length + 1).fill(0));
    for (let ix = heard.length - 1; ix >= 0; ix--) {
        for (let jx = words.length - 1; jx >= 0; jx--) {
            common[ix][jx] = similarWords(heard[ix], words[jx]) ? common[ix + 1][jx + 1] + 1 : Math.max(common[ix + 1][jx], common[ix][jx + 1]);
        }
    }
    const inCommon = heard.map(() => false);
    for (let ix = 0, jx = 0; ix < heard.length && jx < words.length;) {
        if (similarWords(heard[ix], words[jx])) {
            inCommon[ix++] = true;
            jx++;
        } else if (common[ix + 1][jx] >= common[ix][jx + 1]) {
            ix++;
        } else {
            jx++;
        }
    }
    const all = inCommon.every((isCommon) => isCommon);
    const isEcho = inCommon.map((isCommon, ix) => isCommon && (all || inCommon[ix - 1] === true || inCommon[ix + 1] === true));
    const echo = heard.filter((word, ix) => isEcho[ix]);
    const parts = heard.map((word, ix) => (isEcho[ix] ? '\n' : word)).join(' ').split('\n').map((part) => part.trim()).filter((part) => part !== '');
    return {'text': parts.join(' '), parts, 'echo': echo.length > 0 ? echo.join(' ') : null};
}

// Similar words: the same, one starting the other (three letters or more - "sign" and "signed"), or one letter
// different (four letters or more - "send" and "sent")
function similarWords(one, two) {
    if (one === two || (Math.min(one.length, two.length) >= 3 && (one.startsWith(two) || two.startsWith(one)))) {
        return true;
    }
    if (Math.min(one.length, two.length) < 4 || Math.abs(one.length - two.length) > 1) {
        return false;
    }
    const [short, long] = one.length <= two.length ? [one, two] : [two, one];
    let ix = 0;
    while (ix < short.length && short[ix] === long[ix]) {
        ix++;
    }
    return short.slice(short.length === long.length ? ix + 1 : ix) === long.slice(ix + 1);
}


const NUMBER_WORDS = Object.fromEntries([
    ...['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
        'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'].map((word, ix) => [word, ix]),
    ...['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'].map((word, ix) => [word, 20 + 10 * ix])
]);


export class CommandChooser {
    // compiled - from build/compileCommands.mjs
    constructor(compiled) {
        this.commands = compiled.commands;
        const {tokens, ends, children} = compiled.graph;
        this.tokens = tokens;
        this.ends = ends;
        this.children = children;
        this.endTokens = compiled.endTokens;
        this.commaToken = compiled.commaToken;
        this.alternatives = compiled.alternatives;
        this.patterns = compiled.commands.map(({exact, loose}) => ({'exact': new RegExp(exact), 'loose': new RegExp(loose ?? exact)}));
        this.slots = compiled.slots;
        this.lists = compiled.lists ?? [];
        this.hasSlots = compiled.commands.map((command) => command.slots === true);

        // The commands below each node (for the context) - children come after their parents
        this.below = tokens.map(() => new Set());
        for (let node = tokens.length - 1; node >= 0; node--) {
            if (ends[node] >= 0) {
                this.below[node].add(ends[node]);
            }
            for (const child of children[node]) {
                for (const command of this.below[child]) {
                    this.below[node].add(command);
                }
            }
        }
        this.setContext(null);
    }


    // Set the context - the top-level commands are active, plus the commands under the context command and its ancestors,
    // and the answers of the question being asked, if any
    setContext(id, question = null) {
        const ancestors = new Set([id, question].filter((item) => item !== null));
        for (let command = this.commands.find((item) => item.id === id); command; command = this.commands.find((item) => item.id === command.parent)) {
            ancestors.add(command.id);
        }
        this.context = id;
        this.active = this.commands.map((command) => command.parent === null || ancestors.has(command.parent));
        this.live = this.below.map((commands) => [...commands].some((ix) => this.active[ix]));
    }


    // How many of a transcript's tokens (after the start token) begin an active command's phrase - "Show me my mortgage"
    // begins like "show me my balance" (3 words), "I wonder what's for dinner" like nothing (1 word: "I need help")
    commandStart(tokens) {
        let node = 0;
        let count = 0;
        for (const token of tokens.slice(1)) {
            if (token === this.commaToken && node > 0) {
                count += 1;
                continue;
            }
            const child = this.children[node].find((item) => this.live[item] &&
                (this.tokens[item] === token || (this.alternatives[this.tokens[item]] ?? []).includes(token)));
            if (child === undefined) {
                break;
            }
            node = child;
            count += 1;
        }
        return count;
    }


    // The active commands
    activeCommands() {
        return this.commands.filter((_, ix) => this.active[ix]);
    }


    // Score the active commands against a finished transcription. Options:
    //   boost - how much more likely a command is than the model's general language prior assumes
    //   prune - branches less likely than this are not followed (their probability counts as "none")
    // Returns {choices: [{id, probability}], none, raw: {commands, none}, rows}
    choose(model, transcription, {boost = 20, prune = 0.002} = {}) {
        const cache = model.decoderCache();
        const mass = new Float64Array(this.commands.length);
        const valueMass = this.commands.map(() => new Map());
        const trackPaths = this.hasSlots.some((hasSlots, ix) => hasSlots && this.active[ix]);
        let none = 0;
        let rows = 0;
        let frontier = [{'node': 0, 'token': this.tokens[0], 'logMass': 0, 'parent': -1, 'comma': false, 'path': []}];
        while (frontier.length > 0) {
            const h = model.decoderForward(transcription, cache, frontier.map(({token, parent}) => ({token, parent})));
            const logprobs = model.logProbabilities(h, frontier.length);
            const firstRow = cache.count - frontier.length;
            rows += frontier.length;
            const next = [];
            for (const [row, {node, logMass, comma, path}] of frontier.entries()) {
                const base = row * model.vocabSize;
                const nodeMass = Math.exp(logMass);
                let covered = 0;

                // The end of a phrase
                const command = this.ends[node];
                if (command >= 0 && this.active[command]) {
                    let end = Math.exp(logprobs[base + model.endToken]);
                    for (const token of this.endTokens) {
                        end += Math.exp(logprobs[base + token]);
                    }
                    mass[command] += nodeMass * end;
                    covered += end;

                    // A command with slots - the path's values
                    if (this.hasSlots[command]) {
                        const values = JSON.stringify(this.slotValues(command, model.detokenize(path), 'exact'));
                        valueMass[command].set(values, (valueMass[command].get(values) ?? 0) + nodeMass * end);
                    }
                }

                // The phrases that continue - each child's token, its other-case forms, and an optional comma
                const follow = new Map();
                for (const child of this.children[node]) {
                    if (this.live[child]) {
                        follow.set(this.tokens[child], child);
                    }
                }
                for (const [token, child] of [...follow]) {
                    for (const other of this.alternatives[token] ?? []) {
                        if (!follow.has(other)) {
                            follow.set(other, child);
                        }
                    }
                }
                if (node > 0 && !comma && follow.size > 0 && !follow.has(this.commaToken)) {
                    follow.set(this.commaToken, node);
                }
                for (const [token, child] of follow) {
                    const logprob = logprobs[base + token];
                    covered += Math.exp(logprob);
                    if (Math.exp(logMass + logprob) >= prune) {
                        next.push({
                            'node': child,
                            token,
                            'logMass': logMass + logprob,
                            'parent': firstRow + row,
                            'comma': token === this.commaToken,
                            'path': trackPaths ? [...path, token] : path
                        });
                    } else {
                        none += Math.exp(logMass + logprob);
                    }
                }
                none += nodeMass * Math.max(0, 1 - covered);
            }
            frontier = next;
        }

        // Apply the command prior
        const total = mass.reduce((sum, value, ix) => sum + (this.active[ix] ? value : 0), 0);
        const scale = 1 / (boost * total + none);
        const choices = this.commands
            .map((command, ix) => {
                const choice = {'id': command.id, 'probability': boost * mass[ix] * scale};
                if (valueMass[ix].size > 0) {
                    choice.values = JSON.parse([...valueMass[ix]].reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0]);
                }
                return choice;
            })
            .filter((_, ix) => this.active[ix])
            .sort((first, second) => second.probability - first.probability);
        return {choices, 'none': none * scale, 'raw': {'commands': total, none}, rows};
    }


    // Match a transcript to an active command - an exact phrase, or else a phrase with gaps. Returns {id, exact,
    // values}, or null if no command (or more than one) matches.
    matchText(text) {
        for (const kind of ['exact', 'loose']) {
            const matches = this.commands.map((command, ix) => (this.active[ix] ? this.slotValues(ix, text, kind) : null))
                .map((values, ix) => ({'id': this.commands[ix].id, values}))
                .filter(({values}) => values !== null);
            if (matches.length > 0) {
                return matches.length === 1 ? {'id': matches[0].id, 'exact': kind === 'exact', 'values': matches[0].values} : null;
            }
        }
        return null;
    }


    // The exact match of the longest run of words, within any of the parts, that matches one - for a transcript with the
    // page's own words (said) taken out, whose parts can keep bits of them ("yes please oh"), or null (none, or more than
    // one). A run of only the page's words doesn't count ("commands", of "the full list of boys commands").
    matchWithin(parts, said) {
        const saidWords = normalizeText(said).split(' ');
        const isUsers = (span) => span.split(' ').some((word) => !saidWords.some((saidWord) => similarWords(word, saidWord)));
        const partWords = parts.map((part) => part.split(' '));
        for (let length = Math.max(0, ...partWords.map((words) => words.length)); length > 0; length--) {
            const matches = partWords.flatMap((words) => Array.from({'length': Math.max(0, words.length - length + 1)}, (_, start) => words.slice(start, start + length).join(' ')))
                .filter(isUsers).map((span) => this.matchText(span)).filter((match) => match?.exact === true);
            if (matches.length > 0) {
                return new Set(matches.map(({id}) => id)).size === 1 ? matches[0] : null;
            }
        }
        return null;
    }


    // Match text to a command's patterns ("exact" or "loose") - its slot values ({} without slots), or null if the
    // text doesn't match or a value is out of its slot's range
    slotValues(command, text, kind) {
        const match = this.patterns[command][kind].exec(`${normalizeText(text)} `);
        if (match === null || match[0] === ' ') {
            return null;
        }
        const values = {};
        for (const [group, value] of Object.entries(match.groups ?? {})) {
            const list = group.match(/^l(\d+)v(\d+)_/);
            if (value !== undefined && list !== null) {
                values[this.lists[Number(list[1])].name] = this.lists[Number(list[1])].values[Number(list[2])];
            } else if (value !== undefined) {
                const slot = this.slots[Number(group.slice(1, group.indexOf('_')))];
                const number = Number(value);
                if (number < slot.min || number > slot.max) {
                    return null;
                }
                values[slot.name] = number;
            }
        }
        return values;
    }
}
