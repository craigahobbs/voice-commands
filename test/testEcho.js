// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of barge-in's echo removal (lib/chooser.js) - taking the page's own words out of a transcript
// usage: node --test test/testEcho.js
import {CommandChooser, removeEcho} from '../lib/chooser.js';
import assert from 'node:assert/strict';
import compiled from '../demo/commands.js';
import {test} from 'node:test';


const CONFIRM = 'Transfer 50 dollars to Mom. Shall I send it?';

test('an answer after her words', () => {
    assert.deepEqual(removeEcho('Shall I send it? Yes.', CONFIRM), {'text': 'yes', 'parts': ['yes'], 'echo': 'shall i send it'});
});

test('an answer between her words', () => {
    assert.deepEqual(removeEcho('Transfer $50 to mom. Yes, please. Oh, I send it.', CONFIRM),
        {'text': 'yes please oh', 'parts': ['yes please oh'], 'echo': 'transfer 50 to mom i send it'});
});

test('only her words', () => {
    assert.deepEqual(
        removeEcho('Transfer fifty dollars to Mom.', CONFIRM),
        {'text': '', 'parts': [], 'echo': 'transfer 50 dollars to mom'}
    );
    assert.deepEqual(removeEcho('Send it.', CONFIRM), {'text': '', 'parts': [], 'echo': 'send it'});
});

test('none of her words', () => {
    assert.deepEqual(removeEcho('Yes.', CONFIRM), {'text': 'yes', 'parts': ['yes'], 'echo': null});
    assert.deepEqual(removeEcho('', CONFIRM), {'text': '', 'parts': [], 'echo': null});
});

test('a lone word in common is the user\'s', () => {
    assert.deepEqual(removeEcho('To my mom.', 'Who should I send it to?'), {'text': 'to my mom', 'parts': ['to my mom'], 'echo': null});
});

test('her words misheard', () => {
    // One starting the other, three letters or more
    assert.equal(removeEcho('Sign in.', 'Signed in.').echo, 'sign in');
    // One letter different, four letters or more - changed, added, or dropped
    assert.equal(removeEcho('Shall I sent it?', CONFIRM).echo, 'shall i sent it');
    assert.equal(removeEcho('Transfers 50', CONFIRM).echo, 'transfers 50');
    assert.equal(removeEcho('Trnsfer 50', CONFIRM).echo, 'trnsfer 50');
    // Not similar - too short, or too different
    assert.equal(removeEcho('Mum it now', 'Mom it now').echo, 'it now');
    assert.equal(removeEcho('Sand oat', 'Send it').echo, null);
    assert.equal(removeEcho('Transfers 50', 'Trans 50').echo, 'transfers 50');
    assert.equal(removeEcho('Transferred 50', 'Transfer 50').echo, 'transferred 50');
    assert.equal(removeEcho('Shell sent', 'Shall send').echo, 'shell sent');
    assert.equal(removeEcho('Sending it', 'Send it').echo, 'sending it');
    assert.equal(removeEcho('Sleds it', 'Send it').echo, null);
});

test('the longest run of the user\'s words that matches', () => {
    const chooser = new CommandChooser(compiled);
    chooser.setContext('transfer', 'yesNo');
    assert.deepEqual(chooser.matchWithin(['yes please oh'], CONFIRM), {'id': 'yes', 'exact': true, 'values': {}});
    assert.deepEqual(chooser.matchWithin(['oh', 'never mind'], CONFIRM), {'id': 'cancelTransfer', 'exact': true, 'values': {}});
    assert.equal(chooser.matchWithin(['oh well'], CONFIRM), null);
    assert.equal(chooser.matchWithin([], CONFIRM), null);

    // More than one command - none
    assert.equal(chooser.matchWithin(['yes', 'no'], CONFIRM), null);

    // Only her words - "voice" misheard as "boys", "commands" left
    chooser.setContext(null, 'yesNo');
    assert.equal(chooser.matchWithin(['boys commands'], 'Want the full list of voice commands?'), null);
    assert.deepEqual(chooser.matchWithin(['boys commands'], 'Want some help?'), {'id': 'help', 'exact': true, 'values': {}});

    chooser.setContext('transfer', 'toWhom');
    assert.deepEqual(
        chooser.matchWithin(['say my mom'], 'Who should I send it to?'),
        {'id': 'payeeAnswer', 'exact': true, 'values': {'payee': 'Mom'}}
    );
});
