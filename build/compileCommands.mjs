// Compile a site's command tree (JSON) into a JavaScript module the voice worker loads: each command's phrases are
// expanded and tokenized into a token tree (a trie) that the decoder walks to score every command at once.
//
// usage: node build/compileCommands.mjs <commands.json> <tokenizer.json> <out.js>
//
// Phrase syntax: "[words]" is optional, "(a | b)" is a choice - "show [me] my (balance | account balance)"
import {readFileSync, writeFileSync} from 'node:fs';


// Expand a phrase pattern into its phrases
export function expandPhrase(pattern) {
    let pos = 0;
    const parseSequence = (stop) => {
        let results = [''];
        while (pos < pattern.length && !stop.includes(pattern[pos])) {
            let options;
            if (pattern[pos] === '[') {
                pos++;
                options = [...parseChoice(']'), ''];
                pos++;
            } else if (pattern[pos] === '(') {
                pos++;
                options = parseChoice(')');
                pos++;
            } else {
                let text = '';
                while (pos < pattern.length && !'[]()|'.includes(pattern[pos])) {
                    text += pattern[pos++];
                }
                options = [text];
            }
            results = results.flatMap((result) => options.map((option) => `${result} ${option}`));
        }
        return results;
    };
    const parseChoice = (close) => {
        const options = [...parseSequence(`|${close}`)];
        while (pattern[pos] === '|') {
            pos++;
            options.push(...parseSequence(`|${close}`));
        }
        if (pattern[pos] !== close) {
            throw new Error(`Expected "${close}" in phrase "${pattern}"`);
        }
        return options;
    };
    const phrases = parseSequence('');
    if (pos !== pattern.length) {
        throw new Error(`Unexpected "${pattern[pos]}" in phrase "${pattern}"`);
    }
    return [...new Set(phrases.map((phrase) => phrase.replace(/\s+/g, ' ').trim()).filter((phrase) => phrase !== ''))];
}


// A SentencePiece-style BPE tokenizer (Hugging Face tokenizer.json with byte fallback)
export class Tokenizer {
    constructor(tokenizerJSON) {
        this.vocab = new Map(Object.entries(tokenizerJSON.model.vocab));
        this.ranks = new Map(tokenizerJSON.model.merges.map((merge, rank) => [Array.isArray(merge) ? merge.join(' ') : merge, rank]));
    }

    encode(text) {
        const symbols = Array.from(`\u2581${text.replaceAll(' ', '\u2581')}`);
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


// Compile a command tree
export function compileCommands(tree, tokenizer, startToken) {
    const commands = [];
    const addCommands = (nodes, parent) => {
        for (const node of nodes) {
            if (commands.some((command) => command.id === node.id)) {
                throw new Error(`Duplicate command ID "${node.id}"`);
            }
            commands.push({'id': node.id, parent, 'phrases': node.phrases});
            addCommands(node.commands ?? [], node.id);
        }
    };
    addCommands(tree.commands, null);

    // Expand each command's phrases, with the optional site-wide prefixes and suffixes
    const prefixes = ['', ...(tree.prefixes ?? []).flatMap(expandPhrase)];
    const suffixes = ['', ...(tree.suffixes ?? []).flatMap(expandPhrase)];
    const owners = new Map();
    const tokens = [startToken];
    const parents = [-1];
    const ends = [-1];
    const children = [new Map()];
    for (const [commandIndex, command] of commands.entries()) {
        for (const phrase of command.phrases.flatMap(expandPhrase)) {
            for (const prefix of prefixes) {
                for (const suffix of suffixes) {
                    const text = `${prefix} ${phrase} ${suffix}`.trim();
                    const key = text.toLowerCase();
                    if (owners.has(key)) {
                        if (owners.get(key) !== command.id) {
                            throw new Error(`Phrase "${text}" is in commands "${owners.get(key)}" and "${command.id}"`);
                        }
                        continue;
                    }
                    owners.set(key, command.id);

                    // Add the phrase's tokens to the trie, in sentence case and title case
                    const sentenceCase = text[0].toUpperCase() + text.slice(1);
                    const titleCase = text.replace(/(^|\s)(\S)/g, (match, space, char) => space + char.toUpperCase());
                    for (const variant of new Set([sentenceCase, titleCase])) {
                        let node = 0;
                        for (const token of tokenizer.encode(variant)) {
                            if (!children[node].has(token)) {
                                children[node].set(token, tokens.length);
                                tokens.push(token);
                                parents.push(node);
                                ends.push(-1);
                                children.push(new Map());
                            }
                            node = children[node].get(token);
                        }
                        ends[node] = commandIndex;
                    }
                }
            }
        }
    }
    // The other-case forms of each trie token ("▁History" for "▁history")
    const byLower = new Map();
    for (const [piece, id] of tokenizer.vocab) {
        const lower = piece.toLowerCase();
        byLower.set(lower, [...(byLower.get(lower) ?? []), id]);
    }
    const pieces = new Map([...tokenizer.vocab].map(([piece, id]) => [id, piece]));
    const alternatives = {};
    for (const token of new Set(tokens.slice(1))) {
        const others = byLower.get(pieces.get(token).toLowerCase()).filter((id) => id !== token);
        if (others.length > 0) {
            alternatives[token] = others;
        }
    }
    const endTokens = ['.', '?', '!'].map((piece) => tokenizer.vocab.get(piece));
    return {
        'commands': commands.map(({id, parent, phrases}) => ({id, parent, 'examples': phrases.map((phrase) => expandPhrase(phrase)[0])})),
        'phrases': owners.size,
        'trie': {tokens, parents, ends},
        alternatives,
        endTokens,
        'commaToken': tokenizer.vocab.get(',')
    };
}


if (process.argv[1] === new URL(import.meta.url).pathname) {
    const [commandsPath, tokenizerPath, outPath] = process.argv.slice(2);
    const tree = JSON.parse(readFileSync(commandsPath, 'utf8'));
    const tokenizer = new Tokenizer(JSON.parse(readFileSync(tokenizerPath, 'utf8')));
    const compiled = compileCommands(tree, tokenizer, 1);
    writeFileSync(outPath, `// Generated by build/compileCommands.mjs from ${commandsPath.split('/').pop()} - do not edit\nexport default ${JSON.stringify(compiled)};\n`);
    console.log(`${compiled.commands.length} commands, ${compiled.phrases} phrases, ${compiled.trie.tokens.length} trie nodes`);
}
