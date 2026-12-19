// Tests of listening (lib/listener.js) - each utterance heard whole and matched - and of how a transcript begins like a
// command's phrase, and spoken help (lib/chooser.js)
// usage: node --test test/testListener.js
import {CommandChooser, spokenHelp} from '../lib/chooser.js';
import {Listener} from '../lib/listener.js';
import assert from 'node:assert/strict';
import compiled from '../lib/commands.js';
import {test} from 'node:test';


// Listen to 20 ms frames whose detector states are given (a fake detector), with a fake hearer that hears text
function listen(states, text, {said = null, context = null, question = null} = {}) {
    const messages = [];
    const heard = [];
    const hearer = {'transcribe': (audio) => {
        heard.push(audio.length);
        return text;
    }};
    const listener = new Listener(hearer, new CommandChooser(compiled), {'post': (message) => messages.push(message)});
    listener.chooser.setContext(context, question);
    const queue = [...states];
    listener.detector = {'process': () => queue.shift(), 'reset': () => null, 'noise': -60, 'raise': 0};
    listener.saying(said);
    listener.process(new Float32Array(320 * states.length));
    return {'messages': messages.filter((message) => message.type !== 'level'), heard};
}


test('an utterance is heard whole, with its lead-in, and matched', () => {
    const {messages, heard} = listen(['silence', 'silence', 'start', 'speech', 'speech', 'end', 'silence'], 'show my balance');
    assert.deepEqual(heard, [320 * 6]);
    assert.equal(messages[0].type, 'speech');
    const [, {type, text, match, filler, echo, acted, commandWords, words, seconds}] = messages;
    assert.deepEqual({type, text, match, filler, echo, acted, commandWords, words, seconds}, {
        'type': 'transcript', 'text': 'show my balance', 'match': {'id': 'balance', 'exact': true, 'values': {}}, 'filler': false,
        'echo': null, 'acted': true, 'commandWords': 3, 'words': 3, 'seconds': 0.12
    });
    assert.equal(messages.length, 2);
});

test('a filler sound does not act', () => {
    const {messages} = listen(['start', 'end'], 'hmm');
    assert.equal(messages[1].filler, true);
    assert.equal(messages[1].acted, false);
});

test('while the page speaks, its words are taken out, and only an exact match of the rest acts', () => {
    const said = 'Transfer 50 dollars to Mom. Shall I send it?';
    const options = {said, 'context': 'transfer', 'question': 'yesNo'};
    const {messages} = listen(['start', 'end'], 'shall i send it yes', options);
    assert.equal(messages[1].echo, 'shall i send it');
    assert.deepEqual(messages[1].match, {'id': 'yes', 'exact': true, 'values': {}});
    assert.equal(messages[1].acted, true);
    assert.equal(messages[1].commandWords, 0);
    assert.equal(listen(['start', 'end'], 'shall i send it', options).messages[1].acted, false);
});

test('how many words begin like a command\'s phrase', () => {
    const chooser = new CommandChooser(compiled);
    assert.equal(chooser.commandStart('show me my mortgage'), 3);
    assert.equal(chooser.commandStart('transfer 75 dollars to my aunt'), 5);
    assert.equal(chooser.commandStart('wonder what is for dinner'), 0);
    assert.equal(chooser.commandStart(''), 0);
});


test('spoken help says what can be said now', () => {
    // The bank: anywhere (sign in when signed out), on a page, and with a question open (its page's commands, too)
    assert.equal(spokenHelp(compiled, {'context': 'home', 'unavailable': ['signOut']}),
        'You can check your balance, see your transactions, transfer money, get the weather, change your settings, or sign in.');
    assert.equal(spokenHelp(compiled, {'context': 'transactions', 'unavailable': ['signIn']}),
        'Here you can show only deposits, show only withdrawals, or show them all. ' +
        'And anywhere, you can check your balance, transfer money, get the weather, change your settings, or sign out.');
    assert.equal(spokenHelp(compiled, {'context': 'transfer', 'question': 'howMuch'}),
        'You can say an amount, like 50 dollars, or cancel the transfer.');
    assert.equal(spokenHelp(compiled, {'context': 'balance', 'question': 'yesNo'}), 'You can say yes or no.');

    // A nested page (its commands, then its parent's), a question without help, and nothing to say
    const tree = {
        'commands': [
            {'id': 'a', 'parent': null}, {'id': 'b', 'parent': 'a'}, {'id': 'c', 'parent': 'b'}, {'id': 'd', 'parent': 'a'},
            {'id': 'e', 'parent': null}, {'id': 'answer', 'parent': 'q'}
        ],
        'help': {'a': 'do a', 'b': 'do b', 'c': 'do c', 'd': 'do d'}
    };
    assert.equal(spokenHelp(tree, {'context': 'b'}), 'Here you can do c or do d.');
    assert.equal(spokenHelp(tree, {'context': 'b', 'question': 'q'}), 'Here you can do c or do d.');
    assert.equal(spokenHelp(tree), 'You can do a.');
    assert.equal(spokenHelp({...tree, 'help': {'a': 'do a', 'e': 'do e'}}, {'context': 'a'}), 'You can do e.');
    assert.equal(spokenHelp(tree, {'unavailable': ['a']}), null);
});


test('a long silence keeps a short lead-in, and speech that runs on is heard at its limit', () => {
    // 15 frames (300 ms) of lead-in at most, and at most 6 seconds of speech (300 frames)
    const {heard} = listen([...new Array(20).fill('silence'), 'start', 'speech', 'end'], 'show my balance');
    assert.deepEqual(heard, [320 * 18]);
    const long = listen(['start', ...new Array(310).fill('speech')], 'show my balance');
    assert.deepEqual(long.heard, [320 * 300]);
    assert.equal(long.messages.filter((message) => message.type === 'transcript').length, 1);
});


test('held, the microphone is ignored, and speech in progress is dropped', () => {
    const messages = [];
    const listener = new Listener(null, new CommandChooser(compiled), {'post': (message) => messages.push(message)});
    const queue = ['start', 'speech', 'speech', 'end'];
    listener.detector = {'process': () => queue.shift(), 'reset': () => null, 'noise': -60, 'raise': 0};
    listener.process(new Float32Array(320 * 2));
    listener.hold(true);
    assert.equal(listener.speech, null);
    listener.process(new Float32Array(320 * 2));
    assert.equal(queue.length, 2);
    listener.hold(false);
    listener.process(new Float32Array(320 * 2));
    assert.deepEqual(messages.map((message) => message.type), ['speech']);
});


test('the page\'s words said while speech is in progress are taken out, too', () => {
    const messages = [];
    const hearer = {'transcribe': () => 'how much would you like to transfer 20 dollars'};
    const chooser = new CommandChooser(compiled);
    chooser.setContext('transfer', 'howMuch');
    const listener = new Listener(hearer, chooser, {'post': (message) => messages.push(message)});
    const queue = ['start', 'speech', 'end'];
    listener.detector = {'process': () => queue.shift(), 'reset': () => null, 'noise': -60, 'raise': 0};
    listener.process(new Float32Array(320));
    listener.saying('How much would you like to transfer?');
    assert.equal(listener.detector.raise, 10);
    listener.process(new Float32Array(320 * 2));
    listener.saying(null);
    assert.equal(listener.detector.raise, 0);
    const transcript = messages.find((message) => message.type === 'transcript');
    assert.equal(transcript.echo, 'how much would you like to transfer');
    assert.deepEqual(transcript.match, {'id': 'amountAnswer', 'exact': true, 'values': {'amount': 20}});
    assert.equal(transcript.acted, true);
});
