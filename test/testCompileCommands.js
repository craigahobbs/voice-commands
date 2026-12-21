// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of the command compiler (tools/compileCommands.js) - phrase patterns, the compiled commands' regular expressions
// and expected phrases, its errors, and its command line - and of the validator's helpers (tools/voices.js, tools/wav.js)
// usage: node --test test/testCompileCommands.js
import {CommandChooser, spokenHelp} from '../lib/chooser.js';
import {QUICK_VOICES, VOICES} from '../tools/voices.js';
import {compileCommands, expandPhrase, parsePattern, writeCommands} from '../tools/compileCommands.js';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {Buffer} from 'node:buffer';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import process from 'node:process';
import {readWav} from '../tools/wav.js';
import {test} from 'node:test';
import {tmpdir} from 'node:os';


const root = new URL('..', import.meta.url).pathname;

// A small site - word groups, lists (values with patterns, and plain values), prefixes and suffixes, a page with a
// child command, slots, and a question
const TREE = {
    // simple-esm-lint-disable-next-line no-template-curly-in-string -- "${amount}" is a phrase pattern's dollar amount
    'words': {'amount': '({amount:1-500} [dollars] | ${amount:1-500})'},
    'lists': {'payee': {'Mom': '[my] (mom | mother)', 'Dad': 'dad'}, 'color': ['red', 'blue']},
    'prefixes': ['please'],
    'suffixes': ['thanks'],
    'commands': [
        {'id': 'balance', 'help': 'check your balance', 'examples': ['show my balance'], 'phrases': ['... balance ...'], 'commands': [
            {'id': 'details', 'phrases': ['... details please', 'more details']}
        ]},
        {'id': 'send', 'phrases': ['send <amount> to {payee}', 'save <amount> {payee=Mom}']},
        {'id': 'paint', 'examples': ['paint it {color}'], 'phrases': ['paint {count:1-9} walls']}
    ],
    'questions': [{'id': 'yesNo', 'help': 'say yes or no', 'answers': [
        {'id': 'yes', 'examples': ['yes [please]']},
        {'id': 'no', 'phrases': ['no']}
    ]}]
};


test('phrase patterns - optional words, choices, word groups, and gaps', () => {
    const words = {'thing': '(balance | money)', 'show': '[please] (show | view)'};
    assert.deepEqual(expandPhrase('<show> my <thing> ...', words), [
        'please show my balance ...', 'please show my money ...', 'please view my balance ...', 'please view my money ...',
        'show my balance ...', 'show my money ...', 'view my balance ...', 'view my money ...'
    ]);
    assert.deepEqual(expandPhrase('[a | b]'), ['a', 'b']);
    assert.deepEqual(expandPhrase('(a | a)'), ['a']);
    assert.deepEqual(parsePattern(''), []);
    assert.deepEqual(parsePattern('to {payee}'), [{'word': 'to'}, {'word': '{payee}'}]);

    assert.throws(() => expandPhrase('<nope>'), /^Error: Unknown word group "nope" in phrase "<nope>"$/);
    assert.throws(() => expandPhrase('<constructor>'), /^Error: Unknown word group "constructor" in phrase "<constructor>"$/);
    assert.throws(() => expandPhrase('(a | b'), /^Error: Expected "\)" in phrase "\(a \| b"$/);
    assert.throws(() => expandPhrase('[a)'), /^Error: Expected "]" in phrase "\[a\)"$/);
    assert.throws(() => expandPhrase('a ] b'), /^Error: Unexpected "]" in phrase "a ] b"$/);
    assert.throws(() => expandPhrase('<loop>', {'loop': 'x <loop>'}), /^Error: Word groups nest too deeply in "x <loop>"$/);

    // A choice without parentheses - the whole pattern's
    assert.deepEqual(expandPhrase('show [me] | let me see'), ['show me', 'show', 'let me see']);
    assert.deepEqual(expandPhrase('<show> it', {'show': 'show | view'}), ['show it', 'view it']);
    assert.throws(() => expandPhrase('a | b )'), /^Error: Unexpected "\)" in phrase "a \| b \)"$/);
});


test('a command tree - the commands, their help, slots, lists, and examples', () => {
    const compiled = compileCommands(TREE);
    assert.deepEqual(compiled.commands.map(({id, parent}) => [id, parent]), [
        ['balance', null], ['details', 'balance'], ['send', null], ['paint', null], ['yes', 'yesNo'], ['no', 'yesNo']
    ]);
    assert.deepEqual(compiled.help, {'balance': 'check your balance', 'yesNo': 'say yes or no'});
    assert.equal(compiled.format, 1);
    assert.deepEqual(compiled.slots, [{'name': 'amount', 'min': 1, 'max': 500}, {'name': 'count', 'min': 1, 'max': 9}]);
    assert.deepEqual(compiled.lists, [{'name': 'payee', 'values': ['Mom', 'Dad']}, {'name': 'color', 'values': ['red', 'blue']}]);
    assert.deepEqual(compiled.commands.map(({examples}) => examples), [
        ['show my balance'], ['more details'], ['send <amount> dollars to <payee>', 'save <amount> dollars'], ['paint it <color>'],
        ['yes please'], ['no']
    ]);

    // Slots only where they are; a loose pattern where there are gaps or slots (its groups are numbered apart)
    assert.deepEqual(compiled.commands.map((command) => [command.slots ?? false, 'loose' in command]), [
        [false, true], [false, true], [true, true], [true, true], [false, false], [false, false]
    ]);

    // The phrases without gaps (slots unfilled) - each with the prefixes and suffixes, but not the answers
    assert.equal(compiled.phrases, 2 * 2 * (1 + 1 + 6 + 2) + 3);
});


test('a command tree - matching what was heard', () => {
    const chooser = new CommandChooser(compileCommands(TREE));
    const match = (text) => chooser.matchText(text);
    assert.deepEqual(
        match('please send fifty dollars to my mom thanks'),
        {'id': 'send', 'exact': true, 'values': {'amount': 50, 'payee': 'Mom'}}
    );
    assert.deepEqual(match('send 7 to dad'), {'id': 'send', 'exact': true, 'values': {'amount': 7, 'payee': 'Dad'}});
    assert.deepEqual(match('save $20'), {'id': 'send', 'exact': true, 'values': {'amount': 20, 'payee': 'Mom'}});
    assert.equal(match('send 501 dollars to dad'), null);
    assert.deepEqual(match('paint it blue'), {'id': 'paint', 'exact': true, 'values': {'color': 'blue'}});
    assert.deepEqual(match('paint 3 walls'), {'id': 'paint', 'exact': true, 'values': {'count': 3}});
    assert.deepEqual(match('what is my balance today'), {'id': 'balance', 'exact': false, 'values': {}});
    assert.equal(match('more details'), null);
    assert.equal(match('yes'), null);

    // On the page, its child command; and the question's answers - without prefixes
    chooser.setContext('balance', 'yesNo');
    assert.deepEqual(match('more details thanks'), {'id': 'details', 'exact': true, 'values': {}});
    assert.deepEqual(match('the details please'), {'id': 'details', 'exact': false, 'values': {}});
    assert.deepEqual(match('yes please'), {'id': 'yes', 'exact': true, 'values': {}});
    assert.equal(match('please no'), null);
});


test('a command tree - the expected phrases, and how their words follow each other', () => {
    const {expect} = compileCommands(TREE);
    for (const word of ['balance', 'mother', 'dad', 'blue', 'hundred', 'fifty', 'hmm', 'please', 'thanks']) {
        assert.ok(word in expect.words, word);
    }
    const pairs = new Map(expect.pairs.map(([word, next, count]) => [`${word} ${next}`, count]));

    // A prefix followed by a command's first word; a command's last word by a suffix
    assert.ok(pairs.get('please send') > 0);
    assert.ok(pairs.get('balance thanks') > 0);
    assert.ok(pairs.get('please yes') === undefined);

    // Each command counts the same, however many phrases it has - its patterns the same, and each pattern's phrases; a
    // prefix is followed by a command's first word as often as commands start with it, and a command's last word by a
    // suffix 0.3 times as often as it ends
    const weighted = compileCommands({'prefixes': ['please'], 'suffixes': ['now'], 'commands': [
        {'id': 'a', 'phrases': ['go [home]', 'stop it']}, {'id': 'b', 'phrases': ['bet {n:1-500}']}
    ]});
    const weights = new Map(weighted.expect.pairs.map(([word, next, count]) => [`${word} ${next}`, count]));
    assert.deepEqual(
        [' go', 'go ', 'go home', 'home ', ' stop', 'stop it', 'it ', ' bet', ' please', 'please ', ' now', 'now ', ' hmm', 'hmm ']
            .map((pair) => weights.get(pair)),
        [0.5, 0.25, 0.25, 0.25, 0.5, 0.5, 0.5, 1, 1, 1, 1, 1, 0.111, 0.111]
    );
    assert.deepEqual(['please go', 'please stop', 'please bet'].map((pair) => weights.get(pair)), [0.25, 0.25, 0.5]);
    assert.deepEqual(['go now', 'home now', 'it now', 'dollars now'].map((pair) => weights.get(pair)), [0.075, 0.075, 0.15, undefined]);
    const betEnds = weighted.expect.pairs.filter(([word, next]) => next === 'now' && !['go', 'home', 'it', ''].includes(word));
    assert.ok(Math.abs(betEnds.reduce((sum, [, , count]) => sum + count, 0) - 0.3) < 0.01);

    // Without prefixes or suffixes - and a number slot to 1000
    const plain = compileCommands({'commands': [{'id': 'hi', 'phrases': ['hello there']}, {'id': 'bet', 'phrases': ['bet {n:0-1000}']}]});
    assert.deepEqual(plain.commands[0], {'id': 'hi', 'parent': null, 'examples': ['hello there'], 'exact': '^(?:hello there )$'});
    assert.deepEqual(plain.help, {});
    assert.deepEqual(plain.lists, []);
    assert.deepEqual(plain.slots, [{'name': 'n', 'min': 0, 'max': 1000}]);
    for (const word of ['one', 'thousand', 'nine', 'hundred', 'ninety']) {
        assert.ok(word in plain.expect.words, word);
    }
});


test('a command tree - the next words after two words, where the two narrow them', () => {
    // "go" is followed by its end, "now", or "goal" - after "please" or at the start, by its end or "now" (a one-word
    // phrase after a prefix takes a suffix too), and after "a", by "goal"; the two with the same next words share them
    const {expect} = compileCommands({'prefixes': ['please'], 'suffixes': ['now'], 'commands': [
        {'id': 'go', 'phrases': ['go']}, {'id': 'goal', 'phrases': ['score a go goal']}
    ]});
    assert.deepEqual(expect.triples, {
        'contexts': {'': ['go', 0], 'a': ['go', 1], 'please': ['go', 0]},
        'distributions': [['', 0.77, 'now', 0.23], ['goal', 1]]
    });
});


test('a command tree - a slot named as an object\'s own key is a number slot', () => {
    const compiled = compileCommands({'commands': [{'id': 'bet', 'phrases': ['bet {constructor:1-5}']}]});
    assert.deepEqual(compiled.slots, [{'name': 'constructor', 'min': 1, 'max': 5}]);
    assert.deepEqual(new CommandChooser(compiled).matchText('bet 3'), {'id': 'bet', 'exact': true, 'values': {'constructor': 3}});
});


test('a command tree - a page that isn\'t said, a context for its child commands', () => {
    const compiled = compileCommands({
        'prefixes': ['please'],
        'commands': [
            {'id': 'home', 'phrases': ['go home'], 'commands': [{'id': 'open', 'help': 'open an item', 'phrases': ['open it']}]},
            {'id': 'editor', 'commands': [{'id': 'save', 'help': 'save it', 'phrases': ['save it']}]},
            {'id': 'stop', 'help': 'stop', 'phrases': ['stop']}
        ]
    });
    const editor = compiled.commands.find((command) => command.id === 'editor');
    assert.deepEqual(editor, {'id': 'editor', 'parent': null, 'examples': [], 'exact': '(?!)'});

    // It's never said - not even as nothing but a prefix - and on its page, its child commands are active, but not home's
    const chooser = new CommandChooser(compiled);
    chooser.setContext('editor');
    assert.equal(chooser.matchText('please'), null);
    assert.equal(chooser.matchText(''), null);
    assert.deepEqual(chooser.matchText('please save it'), {'id': 'save', 'exact': true, 'values': {}});
    assert.equal(chooser.matchText('open it'), null);
    assert.equal(spokenHelp(compiled, {'context': 'editor'}), 'Here you can save it. And anywhere, you can stop.');
});


test('a command tree\'s errors', () => {
    const commands = (...nodes) => ({'commands': nodes});
    const errors = [
        [commands({'id': 'a', 'phrases': ['x']}, {'id': 'a', 'phrases': ['y']}), 'Duplicate command or question ID "a"'],
        [commands({'id': 'a'}), 'Command "a" has no examples or phrases'],
        [commands({'id': 'a', 'commands': [{'id': 'b'}]}), 'Command "b" has no examples or phrases'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [{'id': 'a', 'answers': [{'id': 'b', 'phrases': ['y']}]}]},
            'Duplicate command or question ID "a"'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [{'id': 'q', 'answers': []}]}, 'Question "q" has no answers'],
        [{'lists': {'payee': ['Mom']}, ...commands({'id': 'a', 'phrases': ['{payee=Mom}']})}, 'Command "a" has a phrase with no words'],
        [commands({'id': 'a', 'phrases': ['Hi']}, {'id': 'b', 'phrases': ['hi']}), 'Phrase "hi" is in commands "a" and "b"'],
        [{'prefixes': ['please'], ...commands({'id': 'a', 'phrases': ['please go']}, {'id': 'b', 'phrases': ['go']})},
            'Phrase "please go" is in commands "a" and "b"'],
        [{'lists': {'payee': ['Mom']}, ...commands({'id': 'a', 'phrases': ['save {payee=Bob}']})}, 'Unknown list value "{payee=Bob}"'],
        [commands({'id': 'a', 'phrases': ['save {nolist=Bob}']}), 'Unknown list value "{nolist=Bob}"'],
        [{'lists': {'payee': ['Mom']}, ...commands({'id': 'a', 'phrases': ['to {payee}s']})},
            'The list slot "{payee}" must be a word of its own, not "{payee}s"'],
        [commands({'id': 'a', 'phrases': ['bet {n:5-1}']}), 'Bad slot range "{n:5-1}" (the most is 1000000)'],
        [commands({'id': 'a', 'phrases': ['bet {n:0-2000000}']}), 'Bad slot range "{n:0-2000000}" (the most is 1000000)'],

        // A slot that's neither a list's nor a number's - a number slot has its range (a misspelled list name isn't one)
        [commands({'id': 'a', 'phrases': ['bet {n}']}),
            'The slot "{n}" in "bet {n}" isn\'t a list\'s - a number slot has a range: {n:min-max}'],
        [{'lists': {'payee': ['Mom']}, 'words': {'who': '{payees}'}, ...commands({'id': 'a', 'phrases': ['pay <who>']})},
            'The slot "{payees}" in "{payees}" isn\'t a list\'s - a number slot has a range: {payees:min-max}'],

        // The tree's shape (its schema) - its keys and their values' types, where they are: a command's or question's by
        // its ID; and no ID twice (an answer's and its question's, too)
        [{}, 'The command tree has no "commands"'],
        [null, 'The command tree is null, not a command tree'],
        [[], 'The command tree is a list, not a command tree'],
        [{...commands(), 'version': 2}, 'The command tree has the unknown key "version" - a command tree has site, words, ' +
            'lists, prefixes, suffixes, commands, and questions'],
        [{'commands': {}}, 'The command tree: commands is an object, not a list'],
        [{'commands': ['balance']}, 'The command tree: commands[0] is a string, not a command'],
        [commands({'phrases': ['x']}), 'The command tree: commands[0] has no "id"'],
        [commands({'id': '', 'phrases': ['x']}), 'The command tree: commands[0].id is empty - an ID is a string, not empty'],
        [commands({'id': 7, 'phrases': ['x']}), 'The command tree: commands[0].id is a number, not a string'],
        [commands({'id': 'a', 'phrase': ['x']}), 'Command "a" has the unknown key "phrase" - a command has id, description, help, ' +
            'examples, phrases, and commands'],
        [commands({'id': 'a', 'phrases': ['x'], 'constructor': 'y'}), 'Command "a" has the unknown key "constructor" - a command has id, ' +
            'description, help, examples, phrases, and commands'],
        [commands({'id': 'a', 'phrases': ['x', 5]}), 'Command "a": phrases[1] is a number, not a string'],
        [commands({'id': 'a', 'commands': [{'id': 'b', 'phrases': 'x'}]}), 'Command "b": phrases is a string, not a list'],
        [commands({'id': 'a', 'commands': [{'phrases': ['x']}]}), 'Command "a": commands[0] has no "id"'],
        [{'words': ['x'], ...commands()}, 'The command tree: words is a list, not an object'],
        [{'words': {'w': 1}, ...commands()}, 'The command tree: words.w is a number, not a string'],
        [{'lists': {'payee': 'Mom'}, ...commands()}, 'The command tree: lists.payee is a string, not a list or an object'],
        [{'lists': {'payee': ['Mom', true]}, ...commands()}, 'The command tree: lists.payee[1] is a boolean, not a string'],
        [{'lists': {'payee': {'Mom': null}}, ...commands()}, 'The command tree: lists.payee.Mom is null, not a string'],
        [{'site': {}, ...commands()}, 'The command tree: site is an object, not a string'],
        [{...commands(), 'questions': [{'id': 'q'}]}, 'Question "q" has no "answers"'],
        [{...commands(), 'questions': [{'id': 'q', 'answers': [{'phrases': ['y']}]}]}, 'Question "q": answers[0] has no "id"'],
        [{...commands(), 'questions': [{'id': 'q', 'answers': [{'id': 'b', 'help': 'say b', 'phrases': ['y']}]}]},
            'Answer "b" has the unknown key "help" - an answer has id, description, examples, and phrases'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [{'answers': [{'id': 'b', 'phrases': ['y']}]}]},
            'The command tree: questions[0] has no "id"'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [{'id': 'q', 'answers': [{'id': 'q', 'phrases': ['y']}]}]},
            'Duplicate command or question ID "q"'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [
            {'id': 'q', 'answers': [{'id': 'b', 'phrases': ['y']}]}, {'id': 'r', 'answers': [{'id': 'q', 'phrases': ['z']}]}
        ]}, 'Duplicate command or question ID "q"'],
        [{...commands({'id': 'a', 'phrases': ['x']}), 'questions': [
            {'id': 'q', 'answers': [{'id': 'b', 'phrases': ['y']}]}, {'id': 'q', 'answers': [{'id': 'c', 'phrases': ['z']}]}
        ]}, 'Duplicate command or question ID "q"'],

        // Patterns that aren't - a stray "<" or ">", and a slot that isn't one
        [commands({'id': 'a', 'phrases': ['<show my balance']}), 'Unexpected "<" in phrase "<show my balance"'],
        [commands({'id': 'a', 'phrases': ['show > balance']}), 'Unexpected ">" in phrase "show > balance"'],
        [commands({'id': 'a', 'phrases': ['set {level:1-10']}),
            'Bad slot "{level:1-10" in phrase "set {level:1-10" - {name:min-max}, {list}, or {list=value}'],
        [commands({'id': 'a', 'phrases': ['set {level: 1-10}']}),
            'Bad slot "{level:" in phrase "set {level: 1-10}" - {name:min-max}, {list}, or {list=value}'],
        [commands({'id': 'a', 'phrases': ['set level}']}),
            'Bad slot "level}" in phrase "set level}" - {name:min-max}, {list}, or {list=value}'],
        [{'lists': {'payee': ['Mom']}, ...commands({'id': 'a', 'phrases': ['pay x{payee=Mom}']})},
            'Bad slot "x{payee=Mom}" in phrase "pay x{payee=Mom}" - {name:min-max}, {list}, or {list=value}'],

        // A list's values - words, their patterns without slots (a list can't hold itself)
        [{'lists': {'thing': {'A': 'a {thing}'}}, ...commands({'id': 'a', 'phrases': ['get {thing}']})},
            'The list "thing"\'s value "A" ("a {thing}") - a value is a word, its pattern words, not slots'],
        [{'lists': {'payee': ['Credit Card']}, ...commands({'id': 'a', 'phrases': ['pay {payee}']})},
            'The list "payee"\'s value "Credit Card" ("Credit Card") - a value is a word, its pattern words, not slots'],

        // A number in words, matched word by word but heard as one - and a phrase said two ways that are one
        [commands({'id': 'a', 'phrases': ['show the last twenty five transactions']}),
            'Phrase "show the last twenty five transactions" has a number in words - write it in digits ("show the last 25 transactions")'],
        [commands({'id': 'a', 'phrases': ['show (a | one) hundred {n:1-9} items']}),
            'Phrase "show a hundred {n:1-9} items" has a number in words - write it in digits ("show 100")'],
        [commands({'id': 'a', 'phrases': ['page two']}, {'id': 'b', 'phrases': ['page 2']}), 'Phrase "page 2" is in commands "a" and "b"'],

        // A phrase that another command's slot matches - neither would act
        [commands({'id': 'a', 'phrases': ['bet 100']}, {'id': 'b', 'phrases': ['bet {amount:1-500}']}),
            'Phrase "bet 100" is in command "a", and command "b" matches it'],
        [{'lists': {'payee': ['Mom', 'Dad']}, ...commands({'id': 'a', 'phrases': ['pay {payee}']}, {'id': 'b', 'phrases': ['pay mom']})},
            'Phrase "pay mom" is in command "b", and command "a" matches it']
    ];
    for (const [tree, message] of errors) {
        assert.throws(() => compileCommands(tree), {message});
    }

    // A number out of the slot's range isn't its
    const bets = compileCommands(commands({'id': 'a', 'phrases': ['bet 600']}, {'id': 'b', 'phrases': ['bet {amount:1-500}']}));
    assert.deepEqual(new CommandChooser(bets).matchText('bet 600'), {'id': 'a', 'exact': true, 'values': {}});
});


test('a phrase is one command\'s of those active together - pages apart, and two questions\' answers, can share it', () => {
    const page = (id, ...nodes) => ({id, 'commands': nodes});
    const tree = {
        'lists': {'payee': ['Mom', 'Dad']},
        'commands': [
            {'id': 'help', 'phrases': ['help']},
            page('inbox', {'id': 'nextMessage', 'phrases': ['next']}, {'id': 'payMom', 'phrases': ['pay mom']}),
            page(
                'photos', {'id': 'nextPhoto', 'phrases': ['next']}, {'id': 'pay', 'phrases': ['pay {payee}']},
                page('album', {'id': 'nextAlbum', 'phrases': ['next album']})
            )
        ],
        'questions': [
            {'id': 'yesNo', 'answers': [{'id': 'yes', 'phrases': ['yes']}, {'id': 'no', 'phrases': ['no']}]},
            {'id': 'keep', 'answers': [{'id': 'keepIt', 'phrases': ['yes']}, {'id': 'dropIt', 'phrases': ['no']}]}
        ]
    };
    const compiled = compileCommands(tree);
    const chooser = new CommandChooser(compiled);
    for (const [context, question, text, id] of [
        ['inbox', null, 'next', 'nextMessage'], ['photos', null, 'next', 'nextPhoto'], ['album', null, 'next', 'nextPhoto'],
        ['inbox', null, 'pay mom', 'payMom'], ['photos', null, 'pay mom', 'pay'],
        [null, 'yesNo', 'yes', 'yes'], [null, 'keep', 'yes', 'keepIt']
    ]) {
        chooser.setContext(context, question);
        assert.equal(chooser.matchText(text)?.id, id, `${context} ${question} ${text}`);
    }
    assert.equal(compiled.phrases, 7);

    // A page under a page that isn't said, apart from the others
    const more = page('more', page('evenMore', {'id': 'nextMore', 'phrases': ['next']}));
    assert.equal(compileCommands({...tree, 'commands': [...tree.commands, more]}).phrases, 7);

    // Active together - a page's and a page's under it, a page's and a top-level command, an answer and a command
    const errors = [
        [{...tree, 'commands': [
            page('photos', {'id': 'nextPhoto', 'phrases': ['next']}, page('album', {'id': 'nextAlbum', 'phrases': ['next']}))
        ]},
            'Phrase "next" is in commands "nextPhoto" and "nextAlbum"'],
        [{...tree, 'commands': [{'id': 'nextAlbum', 'phrases': ['next']}, page('photos', {'id': 'nextPhoto', 'phrases': ['next']})]},
            'Phrase "next" is in commands "nextAlbum" and "nextPhoto"'],
        [{...tree, 'commands': [page('photos', {'id': 'noPhoto', 'phrases': ['no']})]}, 'Phrase "no" is in commands "noPhoto" and "no"'],
        [{...tree, 'commands': [page('photos', {'id': 'payMom', 'phrases': ['pay mom']}, {'id': 'pay', 'phrases': ['pay {payee}']})]},
            'Phrase "pay mom" is in command "payMom", and command "pay" matches it']
    ];
    for (const [errorTree, message] of errors) {
        assert.throws(() => compileCommands(errorTree), {message});
    }
});


test('a command tree\'s module file - and from the command line', () => {
    const directory = mkdtempSync(join(tmpdir(), 'compile-commands-'));
    try {
        const treePath = join(directory, 'site.json');
        writeFileSync(treePath, JSON.stringify(TREE));
        const summary = writeCommands(treePath, join(directory, 'commands.js'));
        assert.match(summary, /^6 commands, 43 phrases, \d+ expected words and \d+ word pairs, \d+ KB$/);
        const source = readFileSync(join(directory, 'commands.js'), 'utf8');
        assert.ok(source.startsWith('// Generated by voice-commands-compile from site.json - do not edit\nexport default {'));
        assert.deepEqual(JSON.parse(source.slice(source.indexOf('{'), -2)), compileCommands(TREE));

        const output = execFileSync(process.execPath, ['tools/compileCommands.js', treePath, join(directory, 'cli.js')], {'cwd': root});
        assert.equal(`${output}`, `${summary}\n`);
        assert.equal(readFileSync(join(directory, 'cli.js'), 'utf8'), source);

        // Its usage, and a tree that doesn't compile - errors, not stack traces
        const cli = (...args) => spawnSync(process.execPath, ['tools/compileCommands.js', ...args], {'cwd': root, 'encoding': 'utf8'});
        const usage = cli(treePath);
        assert.deepEqual([usage.status, usage.stderr], [2, 'usage: voice-commands-compile <commands.json> <out.js>\n']);
        writeFileSync(treePath, JSON.stringify({'commands': [{'id': 'a', 'examples': ['a']}, {'id': 'a', 'examples': ['b']}]}));
        const failed = cli(treePath, join(directory, 'failed.js'));
        assert.deepEqual([failed.status, failed.stderr], [1, 'voice-commands-compile: Duplicate command or question ID "a"\n']);
    } finally {
        rmSync(directory, {'recursive': true, 'force': true});
    }
});


test('the validator\'s voices - the quick ones are some of all', () => {
    assert.equal(VOICES.length, 28);
    assert.equal(QUICK_VOICES.length, 8);
    assert.deepEqual(QUICK_VOICES.filter((voice) => !VOICES.includes(voice)), []);
});


test('the validator\'s WAV files - 16-bit, 16 kHz, mono', () => {
    const directory = mkdtempSync(join(tmpdir(), 'wav-'));
    try {
        // A WAV file with another chunk before its format
        const wav = (rate, samples) => {
            const data = Buffer.alloc(2 * samples.length);
            samples.forEach((sample, ix) => data.writeInt16LE(sample, 2 * ix));
            const list = Buffer.from('LIST\u0004\u0000\u0000\u0000abcd', 'latin1');
            const format = Buffer.alloc(24);
            format.write('fmt ', 0, 'ascii');
            format.writeUInt32LE(16, 4);
            format.writeUInt16LE(1, 8);
            format.writeUInt16LE(1, 10);
            format.writeUInt32LE(rate, 12);
            format.writeUInt32LE(2 * rate, 16);
            format.writeUInt16LE(2, 20);
            format.writeUInt16LE(16, 22);
            const header = Buffer.alloc(8);
            header.write('data', 0, 'ascii');
            header.writeUInt32LE(data.length, 4);
            const riff = Buffer.alloc(12);
            riff.write('RIFF', 0, 'ascii');
            riff.writeUInt32LE(4 + list.length + format.length + header.length + data.length, 4);
            riff.write('WAVE', 8, 'ascii');
            return Buffer.concat([riff, list, format, header, data]);
        };
        writeFileSync(join(directory, 'ok.wav'), wav(16000, [0, 16384, -32768]));
        assert.deepEqual(readWav(join(directory, 'ok.wav')), Float32Array.from([0, 0.5, -1]));
        writeFileSync(join(directory, 'fast.wav'), wav(44100, [0]));
        const fast = join(directory, 'fast.wav');
        assert.throws(() => readWav(fast), {'message': `${fast}: expected 16 kHz, got 44100`});
    } finally {
        rmSync(directory, {'recursive': true, 'force': true});
    }
});
