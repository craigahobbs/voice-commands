// Tests of listening (lib/listener.js) - each utterance heard whole and matched - and of how a transcript begins like a
// command's phrase (lib/chooser.js)
// usage: node --test test/testListener.mjs
import {CommandChooser} from '../lib/chooser.js';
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
    const {type, text, match, filler, echo, acted, commandWords, words, seconds} = messages[1];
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
