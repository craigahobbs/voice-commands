// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of listening (lib/listener.js) - each utterance heard whole and matched - and of how a transcript begins like a
// command's phrase, and spoken help (lib/chooser.js)
// usage: node --test test/testListener.js
import {CommandChooser, spokenHelp} from '../lib/chooser.js';
import {Listener} from '../lib/listener.js';
import assert from 'node:assert/strict';
import compiled from '../demo/commands.js';
import {test} from 'node:test';


// Listen to 20 ms frames whose detector states are given (a fake detector), with a fake hearer that hears text (and, as
// general speech, the free text - the text by default)
function listen(states, text, {said = null, context = null, question = null, dictation = null, free = text, stopCommands} = {}) {
    const messages = [];
    const heard = [];
    const hearer = {
        'transcribe': (audio, {expected = true} = {}) => {
            if (!expected) {
                return free;
            }
            heard.push(audio.length);
            return text;
        }
    };
    const listener = new Listener(hearer, new CommandChooser(compiled), {stopCommands, 'post': (message) => messages.push(message)});
    listener.chooser.setContext(context, question);
    listener.dictate(dictation);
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
    const [, {type, text, match, filler, echo, acted, dictation, commandWords, words, seconds}] = messages;
    assert.deepEqual({type, text, match, filler, echo, acted, dictation, commandWords, words, seconds}, {
        'type': 'transcript', 'text': 'show my balance', 'match': {'id': 'balance', 'exact': true, 'values': {}}, 'filler': false,
        'echo': null, 'acted': true, 'dictation': null, 'commandWords': 3, 'words': 3, 'seconds': 0.12
    });
    assert.equal(messages.length, 2);
});

test('an error hearing an utterance ends it - the error is not met again at its next frame', () => {
    const messages = [];
    let fails = 1;
    const hearer = {
        'transcribe': () => {
            if (fails-- > 0) {
                throw new Error('no hearing');
            }
            return 'show my balance';
        }
    };
    const listener = new Listener(hearer, new CommandChooser(compiled), {'post': (message) => messages.push(message)});
    const resets = [];
    const queue = ['start', ...new Array(299).fill('speech'), 'speech', 'speech', 'start', 'end'];
    listener.detector = {'process': () => queue.shift(), 'reset': () => resets.push(queue.length), 'noise': -60, 'raise': 0};

    // 6 seconds of speech (300 frames) is heard, and fails - its later frames are not speech to hear
    assert.throws(() => listener.process(new Float32Array(320 * 300)), {'message': 'no hearing'});
    assert.deepEqual(resets, [4]);
    listener.process(new Float32Array(320 * 2));
    assert.deepEqual(messages.filter((message) => message.type === 'transcript'), []);

    // The next utterance is heard
    listener.process(new Float32Array(320 * 2));
    assert.deepEqual(messages.filter((message) => message.type === 'transcript').map(({text, acted}) => [text, acted]),
        [['show my balance', true]]);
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

test('a stop command acts on all that was heard over the page\'s speech, on any page, even when the page says its words', () => {
    const options = {'said': 'You can say cancel it.', 'context': 'transfer'};
    const transcript = (text, stopCommands) => listen(['start', 'end'], text, {...options, stopCommands}).messages[1];
    const plain = transcript('cancel it');
    assert.equal(plain.echo, 'cancel it');
    assert.equal(plain.acted, false);
    const stop = transcript('cancel it', ['cancelTransfer']);
    assert.deepEqual(stop.match, {'id': 'cancelTransfer', 'exact': true, 'values': {}});
    assert.equal(stop.acted, true);

    // Not all of what was heard - her own words, too
    assert.equal(transcript('say cancel it', ['cancelTransfer']).acted, false);

    // Another command doesn't
    assert.equal(transcript('cancel it', ['stopListening']).acted, false);

    // On any page - and when none of her words were taken out
    const [, anywhere] = listen(['start', 'end'], 'cancel it', {'said': 'Hello there.', 'stopCommands': ['cancelTransfer']}).messages;
    assert.deepEqual([anywhere.echo, anywhere.match?.id, anywhere.acted], [null, 'cancelTransfer', true]);

    // Not over her speech, it's a command as any other (not on this page)
    const [, quiet] = listen(['start', 'end'], 'cancel it', {'stopCommands': ['cancelTransfer']}).messages;
    assert.deepEqual([quiet.match, quiet.acted], [null, false]);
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

    // A nested page (its commands, then its parent's), a question without help, and nothing to say - a command without
    // help isn't mentioned, whatever its ID (an object's own key, "constructor")
    const tree = {
        'commands': [
            {'id': 'a', 'parent': null}, {'id': 'b', 'parent': 'a'}, {'id': 'c', 'parent': 'b'}, {'id': 'd', 'parent': 'a'},
            {'id': 'e', 'parent': null}, {'id': 'constructor', 'parent': null}, {'id': 'answer', 'parent': 'q'}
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


test('in dictation, speech is free text - but its commands act on an exact match', () => {
    // Free speech - heard again with the general language model
    const free = listen(['start', 'end'], 'what is my balance of nature', {'dictation': ['help'], 'free': 'what is the balance of nature'});
    assert.equal(free.messages[1].acted, false);
    assert.equal(free.messages[1].dictation, 'what is the balance of nature');

    // Its commands act on an exact match - and other commands, or a loose match, are dictation
    const help = listen(['start', 'end'], 'help', {'dictation': ['help'], 'free': 'help'});
    assert.deepEqual([help.messages[1].acted, help.messages[1].dictation], [true, null]);
    const other = listen(['start', 'end'], 'show my balance', {'dictation': ['help']});
    assert.deepEqual([other.messages[1].acted, other.messages[1].dictation], [false, 'show my balance']);
    const messages = [];
    const tree = {
        'commands': [{'id': 'stop', 'parent': null, 'exact': '^stop $', 'loose': '^(?:\\S+ ){0,3}stop $'}], 'expect': {'pairs': []}
    };
    const looseHearer = {'transcribe': () => 'please just stop'};
    const looseListener = new Listener(looseHearer, new CommandChooser(tree), {'post': (message) => messages.push(message)});
    looseListener.dictate(['stop']);
    const queue = ['start', 'end'];
    looseListener.detector = {'process': () => queue.shift(), 'reset': () => null, 'noise': -60, 'raise': 0};
    looseListener.process(new Float32Array(640));
    const [, loose] = messages.filter((message) => message.type !== 'level');
    assert.deepEqual(loose.match, {'id': 'stop', 'exact': false, 'values': {}});
    assert.deepEqual([loose.acted, loose.dictation], [false, 'please just stop']);

    // A filler sound, or nothing heard as free speech, isn't dictation
    assert.equal(listen(['start', 'end'], 'hmm', {'dictation': []}).messages[1].dictation, null);
    assert.equal(listen(['start', 'end'], 'home', {'dictation': [], 'free': 'uh'}).messages[1].dictation, null);
    assert.equal(listen(['start', 'end'], 'home', {'dictation': [], 'free': ' '}).messages[1].dictation, null);

    // Over the page's speech, it isn't dictation (its echo garbles it) - only its commands act
    const said = 'Here is what I found.';
    const echo = listen(['start', 'end'], 'here is what i found help', {said, 'dictation': ['help']});
    assert.deepEqual([echo.messages[1].acted, echo.messages[1].dictation], [true, null]);
    const echoOther = listen(['start', 'end'], 'here is what i found go home', {said, 'dictation': ['help']});
    assert.deepEqual([echoOther.messages[1].acted, echoOther.messages[1].dictation], [false, null]);
});


test('in dictation, speech pauses longer before it ends, and runs on longer', () => {
    const listener = new Listener(null, new CommandChooser(compiled), {'post': null});
    assert.equal(listener.detector.endFrames, 25);
    listener.dictate([]);
    assert.equal(listener.detector.endFrames, 50);
    listener.dictate(null);
    assert.equal(listener.detector.endFrames, 25);

    // At most 30 seconds of speech (1500 frames)
    const long = listen(['start', ...new Array(1510).fill('speech')], 'tell me a story', {'dictation': []});
    assert.deepEqual(long.heard, [320 * 1500]);
});


test('in dictation, speech is heard when it pauses as long as a command\'s end - its transcript is ready when it ends', () => {
    const messages = [];
    const heard = [];
    const hearer = {
        'transcribe': (audio, {expected = true} = {}) => {
            if (expected) {
                heard.push(audio);
            }
            return 'tell me a story';
        }
    };
    const listener = new Listener(hearer, new CommandChooser(compiled), {'post': (message) => messages.push(message)});
    listener.dictate([]);

    // A fake detector - each frame's state, and the frames of its quiet stretch
    const queue = [];
    const detector = {'process': () => {
        const [state, count] = queue.shift();
        detector.count = count;
        return state;
    }, 'reset': () => null, 'noise': -60, 'level': -60, 'raise': 0, 'count': 0};
    listener.detector = detector;
    const quiet = (count) => Array.from({'length': count}, (unused, ix) => ['speech', ix + 1]);

    // Speech pauses for half a second (25 frames) - it's heard - then goes on, and the first hearing is dropped
    queue.push(['start', 0], ['speech', 0], ...quiet(25));
    listener.process(new Float32Array(320 * queue.length));
    assert.deepEqual(heard.map((audio) => audio.length), [320 * 27]);
    assert.deepEqual(messages.filter((message) => message.type === 'transcript'), []);
    queue.push(['speech', 0], ['speech', 0]);
    listener.process(new Float32Array(320 * queue.length));
    assert.equal(listener.heard, null);

    // It pauses again - it's heard again, and when it ends (a second's pause), that's its transcript
    queue.push(...quiet(49), ['end', 0]);
    listener.process(new Float32Array(320 * queue.length));
    assert.deepEqual(heard.map((audio) => audio.length), [320 * 27, 320 * 54, 320 * 54]);
    assert.equal(heard[2], heard[1]);
    const [transcript] = messages.filter((message) => message.type === 'transcript');
    assert.equal(transcript.dictation, 'tell me a story');
    assert.equal(transcript.seconds, 320 * 54 / 16000);
    assert.equal(listener.heard, null);
});
