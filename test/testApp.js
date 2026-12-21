// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of the Demo Bank demo (demo/app.js) - in jsdom with the demo's page (demo/index.html), voice commands without a
// microphone (lib/voice.js's VoiceCommands, its questions real), a fake speaker, and a fake weather service
// usage: node --test test/testApp.js
import {after, afterEach, before, beforeEach, mock, test} from 'node:test';
import {JSDOM} from 'jsdom';
import {VoiceCommands} from '../lib/voice.js';
import assert from 'node:assert/strict';
import commands from '../demo/commands.js';
import {main} from '../demo/app.js';
import {readFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';


// The demo's page, without its scripts
const HTML = readFileSync(new URL('../demo/index.html', import.meta.url), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');

// 9 AM on a day without a dated reply style
const NOW = new Date(2026, 2, 10, 9).getTime();


// Each command's parent - an answer's is a question, not a command
const PARENTS = new Map(commands.commands.map(({id, parent}) => [id, parent]));

// Voice commands without a microphone - it starts listening at once (or fails, with FakeVoice.fail), and its questions are
// real; act chooses a command (or answers the open question) as one heard does
class FakeVoice extends VoiceCommands {
    constructor(compiled, options) {
        super(compiled, options);
        this.fakeListening = false;
        this.contexts = [];
        this.starts = 0;
        FakeVoice.last = this;
    }

    static microphones() {
        return Promise.resolve(FakeVoice.devices);
    }

    get listening() {
        return this.fakeListening;
    }

    set listening(value) {
        this.fakeListening = value;
    }

    emit(type, detail = {}) {
        this.dispatchEvent(new CustomEvent(type, {detail}));
    }

    start() {
        this.starts += 1;
        if (FakeVoice.fail) {
            this.emit('error', {'code': 'denied', 'message': 'Permission denied'});
        } else {
            this.listening = true;
            this.emit('state', {'state': 'listening', 'message': 'Listening to Desk Mic', 'microphone': 'Desk Mic', 'deviceId': 'desk'});
        }
        return Promise.resolve();
    }

    stop() {
        this.listening = false;
        super.stop();
    }

    act({id, values}) {
        const parent = PARENTS.get(id) ?? null;
        if (parent !== null && !PARENTS.has(parent)) {
            if (parent === this.question) {
                this.answer(id, values);
            }
        } else {
            if (id !== 'help') {
                this.cancel();
            }
            this.emit('choice', {id, values, 'source': 'voice'});
        }
    }

    setContext(id) {
        this.contexts.push(id);
        super.setContext(id);
    }
}

class FakeAudioContext {
    constructor(options) {
        this.options = options;
        this.resumed = 0;
        FakeAudioContext.made += 1;
    }

    resume() {
        this.resumed += 1;
    }
}


// The demo in a new page - its window, voice, speeches, and log
function demo({url = 'https://bank.test/', local = {}, session = {}, language = null, geolocation = null, fetch = null} = {}) {
    const {window} = new JSDOM(HTML, {url});
    for (const [key, value] of Object.entries(local)) {
        window.localStorage.setItem(key, value);
    }
    for (const [key, value] of Object.entries(session)) {
        window.sessionStorage.setItem(key, value);
    }
    if (language !== null) {
        Object.defineProperty(window.navigator, 'language', {'value': language});
    }
    Object.defineProperty(window.navigator, 'geolocation', {'value': geolocation});
    window.fetch = fetch;
    window.AudioContext = FakeAudioContext;

    // The speeches - each finishes, fails, or stops when told
    const speeches = [];
    const speak = (text, options) => {
        const speech = {text, options, 'stopped': false};
        speech.finished = new Promise((resolve, reject) => {
            speech.finish = resolve;
            speech.fail = reject;
        });
        speech.stop = () => {
            speech.stopped = true;
            speech.finish();
        };
        speeches.push(speech);
        return speech;
    };
    main(window, {'Voice': FakeVoice, speak});
    const {document} = window;
    return {
        window, document, speeches,
        'voice': FakeVoice.last,
        'log': window.voiceLog,
        'element': (id) => document.getElementById(id),
        'said': () => window.voiceLog.filter((entry) => entry.event === 'said').map((entry) => entry.text)
    };
}

// Settle the promises waiting, and the page's events
const flush = async (count = 3) => {
    for (let ix = 0; ix < count; ix++) {
        await setImmediate();
    }
};

// A command or answer spoken
async function act(app, id, values = {}) {
    app.voice.act({id, values, 'source': 'voice'});
    await flush();
}

// What was heard
function heard(app, detail) {
    app.voice.emit('transcript', {
        'text': 'show my mortgage', 'match': null, 'filler': false, 'echo': null, 'acted': false, 'commandWords': 0, 'words': 3,
        'seconds': 1.2, 'ms': 40, ...detail
    });
}

// Finish her speeches, and wait the moment after them
async function finishSpeaking(app) {
    for (const speech of app.speeches) {
        speech.finish();
    }
    await flush();
    mock.timers.tick(250);
    await flush();
}

const transactionRows = (app) => app.element('page').querySelectorAll('table.data tr').length - 1;


before(() => {
    globalThis.document = {'baseURI': 'https://bank.test/'};
});

after(() => {
    delete globalThis.document;
});

beforeEach(() => {
    mock.timers.enable({'apis': ['setTimeout', 'Date'], 'now': NOW});
    mock.method(Math, 'random', () => 0);
    FakeVoice.devices = [];
    FakeVoice.fail = false;
    FakeAudioContext.made = 0;
});

afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
});


test('the home page, signed out - and the commands you can say here', () => {
    const app = demo();
    assert.match(app.element('page').textContent, /Welcome to Demo Bank/);
    assert.equal(app.element('account').textContent, 'Not signed in');
    assert.deepEqual(app.voice.contexts, ['home']);
    const sayable = [...app.element('say').children].map((item) => item.textContent);
    assert.equal(sayable.length, commands.commands.filter((command) => command.parent === null).length);
    assert.equal(sayable[0], `"${commands.commands[0].examples[0]}"`);
    assert.deepEqual(app.log, [{'event': 'page', 'page': 'home'}]);
    assert.equal(app.element('advanced').hidden, true);
    assert.equal(app.element('assistant-label').textContent, 'Turn on voice');
    assert.equal(app.voice.bargeIn, true);
    // Without ?debug, window.voice is the page's voice panel (its ID)
    assert.equal(app.window.voice, app.element('voice'));
});


test('a protected page - sign in first, then go there', async () => {
    const app = demo({'url': 'https://bank.test/#/balance'});
    await flush();
    assert.equal(app.window.location.hash, '#/signin?next=balance');
    assert.match(app.element('page').textContent, /Sign in \(demo\)/);

    // Signed in from the button - on to the page asked for
    app.element('signin').click();
    await flush();
    assert.equal(app.window.location.hash, '#/balance');
    assert.match(app.element('page').textContent, /Account balance/);
    assert.equal(app.element('account').textContent, 'Signed in (demo)');
    assert.equal(app.window.sessionStorage.getItem('signedIn'), 'yes');

    // Signed out - and in again by voice, from another page (to the sign-in page) and on it (to the balance)
    await act(app, 'signOut');
    assert.match(app.element('page').textContent, /Signed out\./);
    await act(app, 'balance');
    await act(app, 'home');
    await act(app, 'signIn');
    await act(app, 'signIn');
    assert.equal(app.window.location.hash, '#/balance');
    assert.deepEqual(app.said(), [
        'Signed out. Goodbye!', 'Please sign in first.', 'Going to the home page.', 'Going to sign in.', 'You\'re signed in.'
    ]);
});


test('pages by voice - and the page you are on, again', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    for (const id of ['transactions', 'settings', 'home', 'home']) {
        await act(app, id);
    }
    assert.deepEqual(app.said(), [
        'Going to your transactions.', 'Going to settings.', 'Going to the home page.', 'Going to the home page.'
    ]);
    assert.deepEqual(app.voice.contexts, ['home', 'transactions', 'settings', 'home', 'home']);
    assert.equal(app.log.filter((entry) => entry.event === 'page').length, 5);
});


test('transactions - filtered by voice and by button', async () => {
    const app = demo({'url': 'https://bank.test/#/transactions', 'session': {'signedIn': 'yes'}});
    assert.equal(transactionRows(app), 8);
    await act(app, 'deposits');
    assert.equal(transactionRows(app), 3);
    await act(app, 'withdrawals');
    assert.equal(transactionRows(app), 5);
    await act(app, 'allTransactions');
    assert.equal(transactionRows(app), 8);
    app.document.querySelector('[data-filter="deposits"]').click();
    assert.equal(transactionRows(app), 3);
    assert.equal(app.document.querySelector('[data-filter="deposits"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(app.said(), ['Showing only deposits.', 'Showing only withdrawals.', 'Showing all transactions.']);
});


test('a transfer - asked how much and to whom, confirmed, and sent', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    await act(app, 'transfer');
    assert.equal(app.window.location.hash, '#/transfer');
    assert.equal(app.voice.question, 'howMuch');
    assert.equal(app.element('send-transfer').disabled, true);

    // The Yes and No buttons are a yes-or-no question's - not this one's
    assert.equal(app.element('caption').hidden, false);
    assert.equal(app.element('caption-answers').hidden, true);
    await act(app, 'amountAnswer', {'amount': 20});
    assert.equal(app.voice.question, 'toWhom');
    assert.equal(app.element('caption-answers').hidden, true);
    assert.match(app.element('page').textContent, /\$20\.00/);
    await act(app, 'payeeAnswer', {'payee': 'Dad'});
    assert.equal(app.voice.question, 'yesNo');
    assert.equal(app.element('caption-answers').hidden, false);
    await act(app, 'yes');
    assert.equal(app.window.location.hash, '#/balance');
    assert.match(app.element('page').textContent, /Sent \$20\.00 to Dad - a demo, so no money moved\./);
    assert.deepEqual(app.said(), [
        'How much would you like to transfer?', 'Who should I send it to?', 'Transfer 20 dollars to Dad. Send it?',
        'Done. 20 dollars sent to Dad.'
    ]);
    assert.deepEqual(app.log.filter((entry) => entry.event === 'answer').map((entry) => entry.id), ['amountAnswer', 'payeeAnswer', 'yes']);
});


test('a transfer - to savings, changed, not sent, then sent and canceled from the buttons', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    await act(app, 'transfer', {'amount': 50, 'payee': 'Savings'});
    await act(app, 'no');
    assert.deepEqual(app.said().slice(-2), ['Transfer 50 dollars to savings. Send it?', 'Okay, not sent.']);

    // On the transfer page, a change keeps the rest
    await act(app, 'transfer', {'amount': 60});
    assert.match(app.element('page').textContent, /\$60\.00/);
    assert.match(app.element('page').textContent, /Savings/);
    await act(app, 'transfer', {'payee': 'Mom'});
    assert.match(app.element('page').textContent, /\$60\.00/);
    assert.match(app.element('page').textContent, /Mom/);
    assert.equal(app.voice.question, 'yesNo');

    // Send, with the question open - its answer; then with none
    app.element('send-transfer').click();
    await flush();
    assert.deepEqual(app.said().slice(-3), [
        'Transfer 60 dollars to savings. Shall I send it?', 'Transfer 60 dollars to Mom. Send it?', 'Done. 60 dollars sent to Mom.'
    ]);
    await act(app, 'transfer', {'amount': 5, 'payee': 'Landlord'});
    await act(app, 'no');
    app.element('send-transfer').click();
    await flush();
    assert.deepEqual(app.said().slice(-3), [
        'Transfer 5 dollars to your landlord. Shall I send it?', 'Okay, not sent.', 'Done. 5 dollars sent to your landlord.'
    ]);

    // Cancel from the button - and by voice
    await act(app, 'transfer', {'amount': 5, 'payee': 'Mom'});
    app.element('cancel-transfer').click();
    await flush();
    assert.equal(app.voice.question, null);
    assert.match(app.element('page').textContent, /Transfer canceled\./);
    await act(app, 'transfer', {'amount': 5, 'payee': 'Mom'});
    await act(app, 'cancelTransfer');
    assert.deepEqual(app.said().slice(-1), ['Transfer canceled.']);
});


test('a transfer - signed out, unanswered, and nothing to send', async () => {
    const signedOut = demo();
    await act(signedOut, 'transfer', {'amount': 5});
    assert.deepEqual(signedOut.said(), ['Please sign in first.']);

    // No answer to each question in time
    for (const [values, question] of [[{}, 'howMuch'], [{'amount': 5}, 'toWhom'], [{'amount': 5, 'payee': 'Mom'}, 'yesNo']]) {
        const app = demo({'session': {'signedIn': 'yes'}});
        await act(app, 'transfer', values);
        assert.equal(app.voice.question, question);
        await finishSpeaking(app);
        mock.timers.tick(8000);
        await flush();
        assert.equal(app.voice.question, null);
        assert.equal(app.said().length, 1);
    }

    // Nothing to send - the send button does nothing
    const app = demo({'url': 'https://bank.test/#/transfer', 'session': {'signedIn': 'yes'}});
    app.element('send-transfer').dispatchEvent(new app.window.MouseEvent('click'));
    await flush();
    assert.deepEqual(app.said(), []);
});


test('help, and an open question - help leaves it open', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    await act(app, 'help');
    assert.match(app.said()[0], /^You can check your balance, .* or sign out\.$/);
    await act(app, 'transfer');
    await act(app, 'help');
    assert.equal(app.said().at(-1), 'You can say an amount, like 50 dollars, or cancel the transfer.');
    assert.equal(app.voice.question, 'howMuch');
});


test('the settings - the introduction and short replies, by voice and by checkbox', async () => {
    const app = demo({'url': 'https://bank.test/#/settings'});
    assert.match(app.element('page').textContent, /Reply styles on now:\s+none/);
    app.element('intro-setting').checked = false;
    app.element('intro-setting').dispatchEvent(new app.window.Event('change'));
    assert.equal(app.window.localStorage.getItem('voiceIntro'), 'off');
    app.element('short-setting').checked = true;
    app.element('short-setting').dispatchEvent(new app.window.Event('change'));
    assert.equal(app.window.localStorage.getItem('voiceReplies'), 'short');
    assert.match(app.element('page').textContent, /Reply styles on now:\s+Short replies/);
    assert.equal(app.element('short-setting').checked, true);

    // By voice - on the settings page, and elsewhere
    await act(app, 'introOn');
    await act(app, 'normalReplies');
    assert.equal(app.element('intro-setting').checked, true);
    await act(app, 'home');
    await act(app, 'introOff');
    await act(app, 'shortReplies');
    assert.equal(app.window.localStorage.getItem('voiceIntro'), 'off');
    assert.equal(app.window.localStorage.getItem('voiceReplies'), 'short');
    assert.equal(app.speeches.at(-1).options.rate, 1.1);
    // Short replies, then normal
    assert.deepEqual(app.said(), [
        'Okay.', 'Okay, I\'ll say more.', 'Going to the home page.', 'Okay, I won\'t introduce myself.', 'Okay.'
    ]);
});


test('social commands - by the time of day', async () => {
    const app = demo();
    await act(app, 'greeting');
    mock.timers.setTime(new Date(2026, 2, 10, 13).getTime());
    await act(app, 'goodbye');
    mock.timers.setTime(new Date(2026, 2, 10, 20).getTime());
    await act(app, 'greeting');
    mock.timers.setTime(new Date(2026, 2, 10, 3).getTime());
    await act(app, 'goodbye');
    for (const id of ['howAreYou', 'thanks', 'compliment']) {
        await act(app, id);
    }
    assert.deepEqual(app.said(), [
        'Good morning! How can I help?', 'Goodbye! Have a nice afternoon.', 'Hi! What can I do for you?', 'Bye for now!',
        'I\'m doing well, thanks for asking. How can I help?', 'You\'re welcome!', 'Thank you! That\'s kind of you.'
    ]);
});


test('frustration - help offered: yes, no, or no answer', async () => {
    const app = demo();
    await act(app, 'frustration');
    await act(app, 'yes');
    assert.match(app.said().at(-1), /^You can /);
    await act(app, 'frustration');
    await act(app, 'no');
    assert.equal(app.said().at(-1), 'Okay.');
    await act(app, 'frustration');
    await finishSpeaking(app);
    mock.timers.tick(8000);
    await flush();
    assert.deepEqual(app.said().slice(-1), ['Sorry about that. Would you like some help?']);
});


test('near misses - after three, help is offered; declined, not again this visit', async () => {
    const app = demo();
    const nearMiss = {'commandWords': 2, 'words': 3};

    // Not near misses: a filler, too few command words, during a question; and an old one expires
    heard(app, {...nearMiss, 'filler': true});
    heard(app, {'commandWords': 1, 'words': 1});
    heard(app, {'commandWords': 2, 'words': 5});
    heard(app, nearMiss);
    mock.timers.setTime(NOW + 121000);
    heard(app, nearMiss);
    heard(app, nearMiss);
    assert.equal(app.voice.question, null);

    // A command in between starts over
    await act(app, 'thanks');
    heard(app, nearMiss);
    heard(app, nearMiss);
    heard(app, nearMiss);
    await flush();
    assert.equal(app.voice.question, 'yesNo');
    heard(app, nearMiss);
    assert.equal(app.log.filter((entry) => entry.event === 'nearMiss').length, 6);
    await act(app, 'yes');
    assert.match(app.said().at(-1), /^You can /);

    // No answer, then declined - and not offered again
    for (let ix = 0; ix < 3; ix++) {
        heard(app, nearMiss);
    }
    await finishSpeaking(app);
    mock.timers.tick(8000);
    await flush();
    for (let ix = 0; ix < 3; ix++) {
        heard(app, nearMiss);
    }
    await act(app, 'no');
    assert.equal(app.said().at(-1), 'Okay, I won\'t ask again.');
    assert.equal(app.window.sessionStorage.getItem('helpOffers'), 'off');
    for (let ix = 0; ix < 3; ix++) {
        heard(app, nearMiss);
    }
    await flush();
    assert.equal(app.voice.question, null);
});


test('what was heard - the captions, the history, and the log', () => {
    const app = demo();
    const match = {'id': 'balance', 'exact': true, 'values': {}};
    app.element('assistant').dataset.state = 'hearing';
    heard(app, {'text': 'show my balance', match, 'acted': true});
    assert.equal(app.element('assistant').dataset.state, 'listening');
    heard(app, {'text': 'show my balance please', 'match': {...match, 'exact': false}, 'echo': 'okay'});
    heard(app, {'text': 'send it', 'echo': 'send it'});
    heard(app, {'text': 'hmm', 'filler': true});
    assert.equal(app.element('heard').textContent, '"hmm"');
    assert.equal(app.element('timing').textContent, '1.2 s of speech, heard in 40 ms');
    assert.equal(app.element('caption-said').textContent, 'Not a command - say "help" to see what you can say.');
    assert.deepEqual([...app.element('history').children].map((item) => item.textContent), [
        'no action - "hmm" (a filler sound)',
        'no action - "send it" (her own words: "send it")',
        'no action - "show my balance please" (her own words: "okay")',
        'balance - "show my balance"'
    ]);
    assert.deepEqual(app.log.filter((entry) => entry.event === 'transcript').map((entry) => entry.match), [
        'balance', 'balance', null, null
    ]);
});


test('the voice button - on, with the introduction or not; off; and a failed start', async () => {
    const app = demo();
    app.element('assistant').click();
    await flush();
    assert.equal(app.voice.listening, true);
    assert.equal(FakeAudioContext.made, 1);
    assert.deepEqual(app.said(), ['Hi, I\'m Demo Bank\'s voice assistant. How can I help?']);
    assert.equal(app.element('assistant').title, 'Turn off voice (Listening to Desk Mic)');
    app.element('assistant').click();
    assert.equal(app.voice.listening, false);
    assert.equal(app.element('assistant').title,
        'Talk to Demo Bank - speech is recognized in this page, and no audio leaves your computer');
    assert.equal(app.element('voice-status').textContent, 'Off');

    // Without the introduction
    const quiet = demo({'local': {'voiceIntro': 'off'}});
    quiet.element('assistant').click();
    await flush();
    assert.deepEqual(quiet.said(), []);
    assert.equal(quiet.element('caption-said').textContent, 'Listening - try "show my balance" or "help".');

    // A failed start
    FakeVoice.fail = true;
    const failed = demo();
    failed.element('assistant').click();
    await flush();
    assert.equal(failed.element('voice-status').textContent, 'Error: Permission denied');
    assert.equal(failed.element('caption-said').textContent, 'Permission denied');
    assert.deepEqual(failed.said(), []);
});


test('autostart, debug, and the URL\'s reply style and date', async () => {
    const app = demo({'url': 'https://bank.test/?autostart&debug&style=short&date=2026-12-25&bargeIn=off#/settings'});
    await flush();
    assert.equal(app.voice.starts, 1);
    assert.equal(app.window.voice, app.voice);
    assert.equal(app.element('advanced').hidden, false);
    assert.equal(app.voice.bargeIn, false);
    assert.match(app.element('page').textContent, /Short replies; Winter holidays/);
});


test('the microphones - shown once listening, and chosen', async () => {
    FakeVoice.devices = [{'deviceId': 'desk', 'label': 'Desk Mic'}, {'deviceId': 'usb', 'label': ''}];
    const app = demo();
    app.voice.start();
    await flush();
    const select = app.element('microphone');
    assert.equal(app.element('microphone-choice').hidden, false);
    assert.deepEqual([...select.options].map((option) => [option.value, option.text]), [['desk', 'Desk Mic'], ['usb', 'Microphone']]);
    assert.equal(select.value, 'desk');
    select.value = 'usb';
    select.dispatchEvent(new app.window.Event('change'));
    assert.equal(app.voice.deviceId, 'usb');
    assert.equal(app.voice.starts, 2);

    FakeVoice.devices = [];
    const none = demo();
    none.voice.start();
    await flush();
    assert.equal(none.element('microphone-choice').hidden, true);
});


test('loading, levels, and speech', () => {
    const app = demo({'url': 'https://bank.test/?debug'});
    app.voice.emit('state', {'state': 'loading', 'message': 'Loading the speech model'});
    assert.equal(app.element('assistant-label').textContent, 'Starting');

    // Speech starts - only listening becomes hearing; the levels, logged now and then with ?debug
    app.voice.emit('speech');
    assert.equal(app.element('assistant').dataset.state, 'loading');
    app.voice.emit('state', {'state': 'listening', 'message': 'Listening'});
    app.voice.emit('speech');
    assert.equal(app.element('assistant').dataset.state, 'hearing');
    assert.equal(app.element('heard').textContent, 'Listening…');
    for (let ix = 0; ix < 21; ix++) {
        app.voice.emit('level', {'level': -30, 'noise': -60, 'speaking': true});
    }
    assert.equal(app.element('assistant').style.getPropertyValue('--level'), '1.00');
    assert.equal(app.element('voice-level').style.width, '64%');
    assert.equal(app.element('voice-noise').textContent, 'level -30 dB, noise floor -60 dB, hearing speech');
    app.voice.emit('state', {'state': 'listening', 'message': 'Listening'});
    app.voice.emit('level', {'level': -200, 'noise': -60, 'speaking': false});
    assert.equal(app.element('voice-level').style.width, '0%');
    assert.equal(app.element('voice-noise').textContent, 'level -200 dB, noise floor -60 dB');
    assert.deepEqual(app.log.filter((entry) => entry.event === 'level'), [
        {'event': 'level', 'level': -30, 'speaking': true},
        {'event': 'level', 'level': -30, 'speaking': true}
    ]);

    // Without ?debug, levels aren't logged
    const quiet = demo();
    quiet.voice.emit('level', {'level': -30, 'noise': -60, 'speaking': false});
    assert.deepEqual(quiet.log.filter((entry) => entry.event === 'level'), []);
});


test('speech - spoken, talked over, replaced, failed, and turned off', async () => {
    const app = demo();
    app.voice.listening = true;
    await act(app, 'thanks');
    assert.equal(app.element('assistant').dataset.state, 'speaking');
    assert.equal(app.element('said').textContent, 'You\'re welcome!');

    // Talked over - a command stops her
    await act(app, 'compliment');
    assert.equal(app.speeches[0].stopped, true);
    assert.deepEqual(app.log.filter((entry) => entry.event === 'interrupted'), [{'event': 'interrupted', 'text': 'You\'re welcome!'}]);

    // Her speech ends - listening again; a failed speech is logged
    app.speeches[1].finish();
    await flush();
    assert.equal(app.element('assistant').dataset.state, 'listening');
    await act(app, 'thanks');
    app.speeches[2].fail(new Error('no audio'));
    await flush();
    assert.deepEqual(app.log.at(-1), {'event': 'error', 'message': 'speech: no audio'});
    app.voice.listening = false;
    await act(app, 'thanks');
    app.speeches[3].finish();
    await flush();
    assert.equal(app.element('assistant').dataset.state, 'off');

    // An answer stops her, too
    await act(app, 'frustration');
    await act(app, 'no');
    assert.equal(app.speeches[4].stopped, true);

    // Not spoken
    app.element('speak').checked = false;
    await act(app, 'thanks');
    assert.equal(app.speeches.length, 6);
    assert.equal(app.said().at(-1), 'My pleasure.');
});


test('stop listening - after she says so', async () => {
    const app = demo();
    app.voice.start();
    await act(app, 'stopListening');
    assert.equal(app.voice.listening, true);
    app.speeches.at(-1).finish();
    await flush();
    assert.equal(app.voice.listening, false);
    assert.deepEqual(app.said(), ['Turning off voice commands.']);
});


test('the captions fade - but not while a question is open; answered from its buttons', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    await act(app, 'thanks');
    assert.equal(app.element('caption').hidden, false);
    mock.timers.tick(7000);
    assert(app.element('caption').classList.contains('fading'));
    mock.timers.tick(300);
    assert.equal(app.element('caption').hidden, true);

    await act(app, 'transfer', {'amount': 5, 'payee': 'Mom'});
    assert.equal(app.element('caption-answers').hidden, false);
    mock.timers.tick(7300);
    assert.equal(app.element('caption').hidden, false);
    app.document.querySelector('[data-answer="no"]').click();
    await flush();
    assert.equal(app.element('caption-answers').hidden, true);
    assert.equal(app.said().at(-1), 'Okay, not sent.');
});


test('the advanced panel and barge-in - remembered', () => {
    const app = demo({'local': {'voiceAdvanced': 'open', 'voiceBargeIn': 'off'}});
    assert.equal(app.element('advanced').hidden, false);
    assert.equal(app.voice.bargeIn, false);
    app.element('advanced-toggle').click();
    assert.equal(app.element('advanced').hidden, true);
    assert.equal(app.window.localStorage.getItem('voiceAdvanced'), 'closed');
    assert.equal(app.element('advanced-toggle').getAttribute('aria-expanded'), 'false');
    app.element('advanced-toggle').click();
    assert.equal(app.window.localStorage.getItem('voiceAdvanced'), 'open');
    assert.equal(app.element('advanced-toggle').title, 'Hide the voice details');

    const bargeIn = app.element('barge-in');
    bargeIn.checked = true;
    bargeIn.dispatchEvent(new app.window.Event('change'));
    assert.equal(app.voice.bargeIn, true);
    assert.equal(app.window.localStorage.getItem('voiceBargeIn'), 'on');
    bargeIn.checked = false;
    bargeIn.dispatchEvent(new app.window.Event('change'));
    assert.equal(app.window.localStorage.getItem('voiceBargeIn'), 'off');
});


test('going to another page yourself closes the question', async () => {
    const app = demo({'session': {'signedIn': 'yes'}});
    await act(app, 'transfer');
    assert.equal(app.voice.question, 'howMuch');
    app.window.location.hash = '#/home';
    await flush();
    assert.equal(app.voice.question, null);
});


// The weather service and the place names - responses by URL
function weatherFetch({forecast = null, place = {}, status = 200, placeError = false} = {}) {
    const urls = [];
    const fetch = (url) => {
        urls.push(url);
        if (url.startsWith('https://nominatim.openstreetmap.org/')) {
            return placeError ? Promise.reject(new Error('offline')) : Promise.resolve(new Response(JSON.stringify(place)));
        }
        return Promise.resolve(new Response(JSON.stringify(forecast), {status}));
    };
    return {fetch, urls};
}

const FORECAST = {
    'current': {'temperature_2m': 71.6, 'weather_code': 2, 'wind_speed_10m': 5.4},
    'daily': {'temperature_2m_max': [75.2], 'temperature_2m_min': [55.1], 'precipitation_probability_max': [10]}
};

const located = (latitude, longitude) => ({
    'getCurrentPosition': (resolve) => resolve({'coords': {latitude, longitude}})
});


test('the weather - where you are, its place name cached', async () => {
    const {fetch, urls} = weatherFetch({'forecast': FORECAST, 'place': {'address': {'town': 'Kirkland', 'state': 'Washington'}}});
    const app = demo({fetch, 'geolocation': located(47.68, -122.21)});
    await act(app, 'weather');
    await flush();
    assert.equal(app.said().at(-1), 'In Kirkland, it\'s 72 degrees and partly cloudy. High 75, low 55.');
    assert.equal(app.element('page').querySelector('.card').innerHTML,
        '<strong>Kirkland, Washington</strong>: 72 degrees and partly cloudy; high 75, low 55, 10 percent chance of rain, wind 5 mph.');
    const forecastQuery = new URL(urls[1]).searchParams;
    assert.deepEqual([forecastQuery.get('latitude'), forecastQuery.get('longitude'), forecastQuery.get('temperature_unit')],
        ['47.7', '-122.2', 'fahrenheit']);
    assert.equal(new URL(urls[0]).searchParams.get('accept-language'), 'en-US');

    // Again - the place name from the session
    await act(app, 'weather');
    await flush();
    assert.equal(urls.filter((url) => url.startsWith('https://nominatim')).length, 1);
});


test('the weather - in Celsius, place names, and no place', async () => {
    const forecast = {...FORECAST, 'current': {...FORECAST.current, 'weather_code': 42}};
    for (const [address, said] of [
        [{'city': 'Paris', 'country': 'France'}, 'In Paris, it\'s 72 degrees and mixed. High 75, low 55.'],
        [{'village': 'Ely'}, 'In Ely, it\'s 72 degrees and mixed. High 75, low 55.'],
        [{'municipality': 'Oslo'}, 'In Oslo, it\'s 72 degrees and mixed. High 75, low 55.'],
        [{'county': 'Kent'}, 'In Kent, it\'s 72 degrees and mixed. High 75, low 55.'],
        [{'city': 'A<b>&B', 'country': '<i>C</i>'}, 'In A<b>&B, it\'s 72 degrees and mixed. High 75, low 55.'],
        [undefined, 'It\'s 72 degrees and mixed. High 75, low 55.']
    ]) {
        const {fetch, urls} = weatherFetch({forecast, 'place': address === undefined ? {} : {address}});
        const app = demo({fetch, 'language': 'fr-FR', 'geolocation': located(48.85, 2.35)});
        await act(app, 'weather');
        await flush();
        assert.equal(app.said().at(-1), said);
        assert.equal(new URL(urls[1]).searchParams.get('temperature_unit'), 'celsius');
        assert.match(app.element('page').textContent, /km\/h\./);

        // A place's name is text, not HTML
        const place = [address?.city ?? address?.village ?? address?.municipality ?? address?.county, address?.country];
        assert.equal(app.element('page').querySelector('.card strong')?.textContent, address && place.filter(Boolean).join(', '));
        assert.equal(app.element('page').querySelector('.card strong *') ?? null, null);
    }

    // The place name service fails
    const {fetch} = weatherFetch({forecast, 'placeError': true});
    const app = demo({fetch, 'geolocation': located(48.85, 2.35)});
    await act(app, 'weather');
    await flush();
    assert.equal(app.said().at(-1), 'It\'s 72 degrees and mixed. High 75, low 55.');
});


test('the weather - no location, or the service fails', async () => {
    const denied = (message) => ({'getCurrentPosition': (resolve, reject) => reject({message})});
    const failures = [['User denied Geolocation', 'User denied Geolocation'], ['', 'no location'], ['<b>No</b> & no', '<b>No</b> & no']];
    for (const [message, text] of failures) {
        // On the weather page - getting the weather, at once
        const app = demo({'url': 'https://bank.test/#/weather', 'geolocation': denied(message)});
        app.voice.act({'id': 'weather', 'values': {}, 'source': 'voice'});
        assert.match(app.element('page').textContent, /Getting the weather/);
        await flush();
        assert.equal(app.said().at(-1), 'I need your location for the weather.');
        assert.equal(app.element('page').querySelector('.card').textContent, `Sorry, I couldn't get the weather: ${text}`);
    }

    const {fetch} = weatherFetch({'status': 500});
    const app = demo({fetch, 'geolocation': located(47.68, -122.21)});
    await act(app, 'weather');
    await flush();
    assert.equal(app.said().at(-1), 'Sorry, I couldn\'t get the weather.');
    assert.equal(app.element('page').querySelector('.card').textContent,
        'Sorry, I couldn\'t get the weather: the weather service said 500.');
});
