// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of matching (lib/chooser.js) - normalized text, and the slots' values
// usage: node --test test/testChooser.js
import {CommandChooser, isFiller, normalizeText} from '../lib/chooser.js';
import assert from 'node:assert/strict';
import compiled from '../demo/commands.js';
import {test} from 'node:test';


test('text is normalized - lowercase words, apostrophes kept, numbers in digits', () => {
    assert.equal(normalizeText('Show me my BALANCE, please!'), 'show me my balance please');
    assert.equal(normalizeText('I\u2019d like that'), "i'd like that");
    assert.equal(normalizeText('Send $1,500 now'), 'send 1500 now');
    assert.equal(normalizeText('twenty five dollars'), '25 dollars');
    assert.equal(normalizeText('one hundred and five'), '105');
    assert.equal(normalizeText('a hundred dollars'), '100 dollars');
    assert.equal(normalizeText('a thousand'), '1000');
    assert.equal(normalizeText('two thousand five hundred'), '2500');
    assert.equal(normalizeText('twenty five hundred'), '2500');
    assert.equal(normalizeText('one hundred and five thousand and twenty'), '105020');
    assert.equal(normalizeText('zero dollars'), '0 dollars');
    assert.equal(normalizeText('a dollar and five'), 'a dollar and 5');
    assert.equal(normalizeText('five and'), '5 and');
    assert.equal(normalizeText('five hundred and'), '500 and');
    assert.equal(normalizeText(''), '');
});


test('number words out of order are numbers of their own - not their sum', () => {
    assert.equal(normalizeText('one two three'), '1 2 3');
    assert.equal(normalizeText('nineteen ninety nine'), '19 99');
    assert.equal(normalizeText('twenty twenty six'), '20 26');
    assert.equal(normalizeText('twenty ten'), '20 10');
    assert.equal(normalizeText('zero five'), '0 5');
    assert.equal(normalizeText('five zero'), '5 0');
    assert.equal(normalizeText('one hundred two hundred'), '102 hundred');
    assert.equal(normalizeText('one thousand hundred'), '1000 hundred');
    assert.equal(normalizeText('a thousand thousand'), '1000 thousand');
    assert.equal(normalizeText('two thousand three thousand'), '2003 thousand');
    assert.equal(normalizeText('thousand hundred'), 'thousand hundred');
    assert.equal(normalizeText('a and five'), 'a and 5');

    // A word that isn't a number word - an object's own key, though
    assert.equal(normalizeText('the constructor'), 'the constructor');
});


test('filler sounds', () => {
    assert.equal(isFiller('Hmm.'), true);
    assert.equal(isFiller('uh huh'), true);
    assert.equal(isFiller('hmm yes'), false);
});


test('number and list slots have their values, and a number out of its range does not match', () => {
    const chooser = new CommandChooser(compiled);
    chooser.setContext('home', null);
    assert.deepEqual(
        chooser.matchText('Transfer fifty dollars to Mom.'),
        {'id': 'transfer', 'exact': true, 'values': {'amount': 50, 'payee': 'Mom'}}
    );
    assert.deepEqual(
        chooser.matchText('save 20 dollars in savings'),
        {'id': 'transfer', 'exact': true, 'values': {'amount': 20, 'payee': 'Savings'}}
    );
    assert.equal(chooser.matchText('transfer 20000 dollars'), null);
    assert.equal(chooser.matchText('transfer 0 dollars'), null);
});


// Two commands, each with a gap around "y"
const GAPS = {
    'commands': [
        {'id': 'a', 'parent': null, 'exact': '^x $', 'loose': '^(?:\\S+ ){0,3}y (?:\\S+ ){0,3}$'},
        {'id': 'b', 'parent': null, 'exact': '^z $', 'loose': '^(?:\\S+ ){0,3}y (?:\\S+ ){0,3}$'}
    ],
    'slots': [], 'lists': [], 'expect': {'pairs': [['', 'x'], ['x', 'y'], ['', 'z']]}
};


test('more than one match is no match', () => {
    const chooser = new CommandChooser(GAPS);
    assert.deepEqual(chooser.matchText('x'), {'id': 'a', 'exact': true, 'values': {}});
    assert.equal(chooser.matchText('so y then'), null);
});


test('how many words begin like a command\'s phrase - after its last word, none', () => {
    const chooser = new CommandChooser(GAPS);
    assert.equal(chooser.commandStart('x y y'), 2);
});
