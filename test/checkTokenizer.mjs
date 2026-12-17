// Print the JavaScript tokenizer's tokens for the command phrases, one JSON line each (test/checkTokenizer.py compares
// them with Hugging Face's)
// usage: node test/checkTokenizer.mjs <commands.json> <tokenizer.json> | python3 test/checkTokenizer.py <tokenizer.json>
import {Tokenizer, compileCommands, expandPhrase} from '../build/compileCommands.mjs';
import {readFileSync} from 'node:fs';
const [commandsPath, tokenizerPath] = process.argv.slice(2);
const tree = JSON.parse(readFileSync(commandsPath, 'utf8'));
const tokenizer = new Tokenizer(JSON.parse(readFileSync(tokenizerPath, 'utf8')));
const texts = new Set();
const walk = (nodes) => nodes.forEach((node) => { node.phrases.flatMap(expandPhrase).forEach((p) => { texts.add(p[0].toUpperCase() + p.slice(1)); texts.add(`Please ${p} for me`); }); walk(node.commands ?? []); });
walk(tree.commands);
for (const text of ['Hello, wörld — naïve café ✓ 50%', ...texts]) {
    console.log(JSON.stringify([text, tokenizer.encode(text)]));
}
