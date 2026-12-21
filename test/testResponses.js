// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of lib/responses.js, and of the demo's responses (demo/responses.json and the keys demo/app.js says)
// usage: node --test test/testResponses.js
import {Responses, checkResponses} from '../lib/responses.js';
import {styles as speechStyles, voices} from 'picovox';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';


const root = new URL('..', import.meta.url).pathname;

const model = {
    'speech': {'voice': 'female'},
    'responses': {'going': 'Going to {page}.', 'bye': 'Goodbye!', 'hi': ['Hi!', 'Hello!', 'Hey!']},
    'styles': [
        {'id': 'short', 'description': 'Short', 'speech': {'rate': 1.1}, 'responses': {'going': '{page}.', 'hi': 'Hi.'}},
        {'id': 'holidays', 'description': 'Holidays', 'from': '12-15', 'to': '01-02', 'speech': {'style': 'happy'}, 'responses': {
            'bye': 'Happy holidays!', 'hi': 'Season\'s greetings!'
        }},
        {'id': 'campaign', 'description': 'A campaign', 'from': '2027-01-01', 'to': '2027-01-31', 'responses': {'bye': 'Save more!'}}
    ]
};
const on = (date) => new Date(`${date}T12:00`);


test('the package\'s exports', async () => {
    const exports = await import('voice-commands');
    assert.deepEqual(Object.keys(exports).sort(), ['Responses', 'VoiceCommands', 'checkResponses', 'spokenHelp']);
    assert.equal(exports.checkResponses, checkResponses);
});


test('the base responses, with values, capitalized', () => {
    const responses = new Responses(model, {'date': on('2026-06-01')});
    assert.deepEqual(responses.active(), []);
    assert.equal(responses.text('going', {'page': 'the home page'}), 'Going to the home page.');
    assert.equal(responses.text('bye'), 'Goodbye!');
    assert.deepEqual(responses.speech(), {'voice': 'female'});
    responses.styles = ['short'];
    assert.equal(responses.text('going', {'page': 'the home page'}), 'The home page.');

    // A model without styles
    const plain = new Responses({'responses': {'hi': 'hi there.'}});
    assert.deepEqual(plain.active(), []);
    assert.equal(plain.text('hi'), 'Hi there.');
    assert.equal(plain.style('short'), null);
});

test('the chosen styles, then the dated ones, then the base', () => {
    const responses = new Responses(model, {'styles': ['short'], 'date': on('2026-12-20')});
    assert.deepEqual(responses.active(), ['short', 'holidays']);
    assert.equal(responses.text('hi'), 'Hi.');
    assert.equal(responses.text('bye'), 'Happy holidays!');
    assert.deepEqual(responses.speech(), {'voice': 'female', 'rate': 1.1, 'style': 'happy'});
    responses.styles = ['nonesuch'];
    assert.deepEqual(responses.active(), ['holidays']);
    assert.equal(responses.text('hi'), 'Season\'s greetings!');
    assert.equal(responses.style('holidays').description, 'Holidays');
    assert.equal(responses.style('nonesuch'), null);
});

test('the dates - month-day every year, across the new year, and year-month-day once, inclusive', () => {
    const active = (date) => new Responses(model, {'date': on(date)}).active();
    assert.deepEqual(active('2026-12-14'), []);
    assert.deepEqual(active('2026-12-15'), ['holidays']);
    assert.deepEqual(active('2030-12-31'), ['holidays']);
    assert.deepEqual(active('2027-01-02'), ['holidays', 'campaign']);
    assert.deepEqual(active('2027-01-03'), ['campaign']);
    assert.deepEqual(active('2027-01-31'), ['campaign']);
    assert.deepEqual(active('2028-01-15'), []);
    const summer = {
        'responses': {'hi': 'Hi!'},
        'styles': [{'id': 'summer', 'description': 'Summer', 'from': '06-01', 'to': '08-31', 'responses': {}}]
    };
    assert.deepEqual(new Responses(summer, {'date': on('2026-07-04')}).active(), ['summer']);
    assert.deepEqual(new Responses(summer, {'date': on('2026-09-01')}).active(), []);
});

test('a list of texts - one at random, not the last one said', () => {
    const numbers = [0, 0, 0.99, 0.5];
    const responses = new Responses(model, {'date': on('2026-06-01'), 'random': () => numbers.shift()});
    assert.equal(responses.text('hi'), 'Hi!');
    assert.equal(responses.text('hi'), 'Hello!');
    assert.equal(responses.text('hi'), 'Hey!');
    assert.equal(responses.text('hi'), 'Hello!');
    const said = new Set(Array.from({'length': 30}, () => new Responses(model, {'date': on('2026-06-01')}).text('hi')));
    assert.deepEqual([...said].sort(), ['Hello!', 'Hey!', 'Hi!']);
});

test('unknown keys and missing values throw', () => {
    const responses = new Responses(model);
    assert.throws(() => responses.text('nonesuch'), /Unknown response "nonesuch"/);
    assert.throws(() => responses.text('going'), /The response "going" needs the value "page"/);

    // An object's own keys and values only - not its prototype's
    assert.throws(() => responses.text('constructor'), /^Error: Unknown response "constructor"$/);
    const greeting = new Responses({'responses': {'hi': 'Hi {constructor}.'}});
    assert.throws(() => greeting.text('hi'), /^Error: The response "hi" needs the value "constructor"$/);
    assert.equal(greeting.text('hi', {'constructor': 'Ann'}), 'Hi Ann.');
    assert.deepEqual(checkResponses({'responses': {'hi': 'Hi!'}, 'styles': [
        {'id': 'a', 'description': 'A', 'responses': {'toString': 'Hi'}}
    ]}), ['style "a" overrides "toString", which isn\'t a base response']);
});

test('the check', () => {
    assert.deepEqual(checkResponses(model), []);
    assert.deepEqual(checkResponses({'responses': {'hi': 'Hi!'}}), []);
    assert.deepEqual(checkResponses(null), ['"responses" must be an object of responses, by key']);
    assert.deepEqual(checkResponses({'responses': {}}), ['"responses" must be an object of responses, by key']);
    assert.deepEqual(checkResponses({'responses': {'a': 1, 'b': [], 'c': [' '], 'd': 'one two three four'}, 'speech': 'fast'}, 3), [
        '"a" must be a text or a list of texts',
        '"b" must be a text or a list of texts',
        '"c" has an empty text',
        '"d" has 4 words, more than 3: "one two three four"',
        '"speech" must be an object of speech options'
    ]);
    assert.deepEqual(checkResponses({'responses': {'hi': ['Hi!', 'Hello!', 'Hi!']}}), ['"hi" has the text "Hi!" twice']);
    assert.deepEqual(checkResponses({'responses': {'hi': 'Hi!'}, 'styles': {}}), ['"styles" must be a list of styles']);
    assert.deepEqual(checkResponses({'responses': {'going': 'Going to {page}.', 'bad': 7}, 'styles': [
        {'id': 'a', 'description': 'A', 'responses': {'going': '{page} {where}', 'nonesuch': 'Hi', 'bad': 'Hi'}},
        {'id': 'a', 'description': '', 'speech': [], 'responses': {'going': 5}},
        {'description': 'No id', 'from': '12-15', 'responses': null},
        {'id': 'b', 'description': 'B', 'from': '13-01', 'to': '01-02', 'responses': {}},
        {'id': 'c', 'description': 'C', 'from': '2027-02-30', 'to': '12-01', 'responses': {}},
        {'id': 'd', 'description': 'D', 'from': '2027-01-01', 'to': '12-01', 'responses': {}},
        {'id': 'e', 'description': 'E', 'from': '2027-02-01', 'to': '2027-01-01', 'responses': {}},
        {'id': 'f', 'description': 'F', 'from': '02-30', 'to': '2027-01-01', 'responses': {}}
    ]}), [
        '"bad" must be a text or a list of texts',
        'style "a"\'s "going" uses {where}, which the base response doesn\'t',
        'style "a" overrides "nonesuch", which isn\'t a base response',
        'style "a" is defined twice',
        'style "a" needs a description',
        'style "a"\'s "speech" must be an object of speech options',
        'style "a"\'s "going" must be a text or a list of texts',
        'style 3 needs an id',
        'style 3 needs "from" and "to" dates, month-day ("12-15") or year-month-day ("2027-01-01")',
        'style 3 needs "responses", an object of responses by key',
        'style "b" needs "from" and "to" dates, month-day ("12-15") or year-month-day ("2027-01-01")',
        'style "c" needs "from" and "to" dates, month-day ("12-15") or year-month-day ("2027-01-01")',
        'style "d"\'s "from" and "to" dates must both be month-day or both year-month-day',
        'style "e"\'s "from" date is after its "to" date',
        'style "f" needs "from" and "to" dates, month-day ("12-15") or year-month-day ("2027-01-01")'
    ]);
    const leap = {'id': 'leap', 'description': 'Leap day', 'from': '02-29', 'to': '02-29', 'responses': {}};
    assert.deepEqual(checkResponses({'responses': {'hi': 'Hi!'}, 'styles': [leap]}), []);
    assert.throws(() => new Responses({'responses': {'hi': 5}}), /^Error: Invalid responses: "hi" must be a text or a list of texts$/);

    // The most words - 15 by default
    const long = {'responses': {'long': Array.from({'length': 16}, (unused, ix) => `word${ix}`).join(' ')}};
    assert.throws(() => new Responses(long), /has 16 words, more than 15/);
    assert.equal(new Responses(long, {'maxWords': 20}).text('long').split(' ').length, 16);
});


// The demo's responses
const demo = JSON.parse(readFileSync(`${root}demo/responses.json`, 'utf8'));

test('the demo\'s responses check', () => {
    assert.deepEqual(checkResponses(demo), []);
});

// The problems with speech options - PicoVox's voices and styles, and a rate from 0.5 to 2
function speechProblems(speech) {
    const voiceKeys = new Set(voices().map((voice) => voice.key));
    const styleKeys = new Set(speechStyles().map((style) => style.key));
    return [
        ...Object.keys(speech).filter((key) => !['voice', 'style', 'rate'].includes(key)).map((key) => `unknown option "${key}"`),
        ...(speech.voice === undefined || voiceKeys.has(speech.voice) ? [] : [`unknown voice "${speech.voice}"`]),
        ...(speech.style === undefined || styleKeys.has(speech.style) ? [] : [`unknown style "${speech.style}"`]),
        ...(speech.rate === undefined || (speech.rate >= 0.5 && speech.rate <= 2) ? [] : [`rate ${speech.rate}`])
    ];
}

test('the demo\'s speech options are PicoVox\'s', () => {
    for (const speech of [demo.speech, ...demo.styles.map((style) => style.speech)].filter(Boolean)) {
        assert.deepEqual(speechProblems(speech), []);
    }
    const [{'key': voice}] = voices();
    const [{'key': style}] = speechStyles();
    assert.deepEqual(speechProblems({voice, style, 'rate': 1}), []);
    assert.deepEqual(speechProblems({'voice': 'robot', 'style': 'shouty', 'rate': 3, 'pitch': 2}), [
        'unknown option "pitch"', 'unknown voice "robot"', 'unknown style "shouty"', 'rate 3'
    ]);
    assert.deepEqual(speechProblems({'rate': 0.4}), ['rate 0.4']);
});

test('the demo says each response, and only those', () => {
    const app = readFileSync(`${root}demo/app.js`, 'utf8');
    // reply('key' and reply(condition ? 'key' : 'key'
    const replies = [...app.matchAll(/reply\(\s*'(\w+)'/g), ...app.matchAll(/reply\([^()]*?\?\s*'(\w+)'\s*:\s*'(\w+)'/g)];
    const said = new Set(replies.flatMap((match) => match.slice(1)));
    const keys = Object.keys(demo.responses);
    assert.deepEqual(keys.filter((key) => !said.has(key)), []);
    assert.deepEqual([...said].filter((key) => !keys.includes(key)), []);
});
