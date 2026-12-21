// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of voice commands for a web page (lib/voice.js), in a fake browser - its worker, microphone, and audio
// usage: node --test test/testVoice.js
import {VoiceCommands, moduleUrl} from '../lib/voice.js';
import {after, before, beforeEach, mock, test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';


// The fake browser - the globals lib/voice.js uses, and what was done with them
const browser = {};

class FakeWorker {
    constructor(url, options) {
        this.url = String(url);
        this.options = options;
        this.messages = [];
        this.onmessage = null;
        this.onerror = null;
        this.terminated = false;
        browser.workers.push(this);
    }

    postMessage(message) {
        this.messages.push(message);
    }

    terminate() {
        this.terminated = true;
    }

    // A message from the worker
    send(data) {
        this.onmessage({data});
    }

    // The worker's module doesn't load, or an error it didn't catch - true if the event's default (logging it) is prevented
    fail(message) {
        let prevented = false;
        this.onerror({message, 'preventDefault': () => {
            prevented = true;
        }});
        return prevented;
    }
}

class FakeTrack extends EventTarget {
    constructor(label, deviceId) {
        super();
        this.label = label;
        this.deviceId = deviceId;
        this.stopped = false;
    }

    getSettings() {
        return {'deviceId': this.deviceId};
    }

    stop() {
        this.stopped = true;
    }
}

class FakeAudioContext extends EventTarget {
    constructor() {
        super();
        this.state = 'running';
        this.sampleRate = 48000;
        this.destination = {'name': 'destination'};
        this.resumed = 0;
        this.connected = [];
        this.audioWorklet = {'addModule': (url) => browser.addModule(String(url))};
        browser.contexts.push(this);
    }

    resume() {
        this.resumed += 1;
    }

    close() {
        this.state = 'closed';
    }

    // The nodes - each connection is recorded
    node(name) {
        return {name, 'connect': (node) => {
            this.connected.push([name, node.name]);
            return node;
        }};
    }

    createMediaStreamSource() {
        return this.node('source');
    }

    createGain() {
        this.mute = {...this.node('mute'), 'gain': {'value': 1}};
        return this.mute;
    }
}

class FakeAudioWorkletNode {
    constructor(context, name) {
        browser.nodes.push(this);
        this.name = name;
        this.messages = [];
        this.port = {'postMessage': (...args) => this.messages.push(args)};
        this.connect = (node) => node;
    }
}

class FakeMessageChannel {
    constructor() {
        browser.channels.push(this);
        this.port1 = {'name': 'port1'};
        this.port2 = {'name': 'port2'};
    }
}

const mediaDevices = {
    'getUserMedia': (constraints) => browser.getUserMedia(constraints),
    'enumerateDevices': () => Promise.resolve(browser.devices)
};

const globals = {
    'document': {'baseURI': 'https://site.test/app/'},
    'location': {'host': 'site.test'},
    'navigator': {mediaDevices},
    'Worker': FakeWorker,
    'AudioContext': FakeAudioContext,
    'AudioWorkletNode': FakeAudioWorkletNode,
    'MessageChannel': FakeMessageChannel
};
const originals = {};

before(() => {
    for (const [name, value] of Object.entries(globals)) {
        originals[name] = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, {value, 'configurable': true, 'writable': true});
    }
});

after(() => {
    for (const [name, descriptor] of Object.entries(originals)) {
        if (descriptor === undefined) {
            delete globalThis[name];
        } else {
            Object.defineProperty(globalThis, name, descriptor);
        }
    }
});

beforeEach(() => {
    Object.assign(browser, {
        'workers': [], 'contexts': [], 'devices': [], 'constraints': [], 'modules': [], 'nodes': [], 'channels': [],
        'addModule': (url) => {
            browser.modules.push(url);
            return Promise.resolve();
        },
        'getUserMedia': null
    });
    globalThis.navigator.mediaDevices = mediaDevices;
});


// Settle the promises waiting
const flush = () => setImmediate();

// The newest worker
const worker = () => browser.workers.at(-1);

// The worker heard a command (or answer) that acts
const heard = (id) => worker().send({
    'type': 'transcript', 'text': id, 'match': {id, 'exact': true, 'values': {}}, 'acted': true, 'dictation': null, 'ms': 30
});

// A choice heard (heard's)
const choice = (id) => ({id, 'values': {}, 'source': 'voice', 'exact': true, 'text': id, 'ms': 30});

// The events a VoiceCommands dispatches - [type, detail]
function record(voice) {
    const events = [];
    for (const type of ['state', 'level', 'speech', 'transcript', 'choice', 'error', 'question', 'answer', 'dictation']) {
        voice.addEventListener(type, ({detail}) => events.push([type, detail]));
    }
    return events;
}

// The compiled commands - the bank's, in part
const COMMANDS = {
    'format': 1,
    'commands': [
        {'id': 'home', 'parent': null}, {'id': 'help', 'parent': null}, {'id': 'transfer', 'parent': null},
        {'id': 'cancelTransfer', 'parent': 'transfer'}, {'id': 'yes', 'parent': 'yesNo'}, {'id': 'no', 'parent': 'yesNo'},
        {'id': 'payeeAnswer', 'parent': 'toWhom'}
    ],
    'help': {'home': 'go home', 'transfer': 'transfer money', 'cancelTransfer': 'cancel the transfer', 'yesNo': 'say yes or no'}
};

// A microphone stream with one track
function microphone(label = 'Desk Mic', deviceId = 'desk') {
    const track = new FakeTrack(label, deviceId);
    return {track, 'stream': {'getAudioTracks': () => [track], 'getTracks': () => [track]}};
}

// Start listening, the worker loading
async function start(voice, {label, deviceId} = {}) {
    const {track, stream} = microphone(label, deviceId);
    browser.getUserMedia = (constraints) => {
        browser.constraints.push(constraints);
        return Promise.resolve(stream);
    };
    const starting = voice.start();
    await flush();
    worker().send({'type': 'loaded', 'ms': 1500});
    await starting;
    return {track, 'context': browser.contexts.at(-1)};
}


test('the commands and options', () => {
    const voice = new VoiceCommands(COMMANDS);
    assert.deepEqual([voice.bargeIn, voice.echoCancellation, voice.deviceId], [true, true, null]);
    assert.deepEqual([voice.listening, voice.context, voice.question, voice.dictating], [false, null, null, false]);
    const custom = new VoiceCommands(COMMANDS, {'bargeIn': false, 'echoCancellation': false, 'deviceId': 'usb', 'stopCommands': ['home']});
    assert.deepEqual([custom.bargeIn, custom.echoCancellation, custom.deviceId], [false, false, 'usb']);

    // The compiled commands - not the module, its URL, nothing, commands.json (not compiled), or another version's format
    // - and stop commands that are commands
    const notCompiled = {'commands': [{'id': 'home', 'phrases': ['go home']}]};
    for (const commands of [{'default': COMMANDS}, 'demo/commands.js', null, undefined, notCompiled, {...COMMANDS, 'format': 0}]) {
        assert.throws(
            () => new VoiceCommands(commands),
            new TypeError(
                "VoiceCommands: the commands are the compiled commands - the module's default export, compiled by this " +
                "version's voice-commands-compile"
            )
        );
    }
    assert.throws(
        () => new VoiceCommands(COMMANDS, {'stopCommands': ['home', 'stop', 'yesNo']}),
        new Error('VoiceCommands: the stop commands "stop", "yesNo" aren\'t commands')
    );
});


test('a module\'s URL, by the import map (in Node, its resolution) - null if there is none', () => {
    assert(moduleUrl('picohear').endsWith('/node_modules/picohear/lib/index.js'));
    assert.equal(moduleUrl('not-a-package'), null);
});


test('help - what can be said, for the context and the open question', () => {
    const voice = new VoiceCommands(COMMANDS);
    assert.equal(voice.help(), 'You can go home or transfer money.');
    voice.setContext('transfer');
    assert.equal(voice.help(), 'Here you can cancel the transfer. And anywhere, you can go home.');
    assert.equal(voice.help({'unavailable': ['home']}), 'Here you can cancel the transfer.');
});


test('the microphones - none on an insecure page', async () => {
    browser.devices = [
        {'kind': 'audioinput', 'deviceId': 'desk', 'label': 'Desk Mic', 'groupId': 'g'},
        {'kind': 'videoinput', 'deviceId': 'cam', 'label': 'Camera'}
    ];
    assert.deepEqual(await VoiceCommands.microphones(), [{'deviceId': 'desk', 'label': 'Desk Mic'}]);
    globalThis.navigator.mediaDevices = undefined;
    assert.deepEqual(await VoiceCommands.microphones(), []);
});


test('loading - once, with the context; an error', async () => {
    const voice = new VoiceCommands(COMMANDS, {'stopCommands': ['cancelTransfer']});
    const events = record(voice);
    voice.setContext('home');
    assert.equal(voice.context, 'home');
    const loading = voice.load();
    assert.equal(voice.load(), loading);
    assert.equal(browser.workers.length, 1);
    const [first] = browser.workers;
    assert(first.url.endsWith('/lib/worker.js'));
    assert.deepEqual(first.options, {'type': 'module'});
    assert.deepEqual(first.messages, [
        {'type': 'load', 'commands': COMMANDS, 'picohear': moduleUrl('picohear'), 'stopCommands': ['cancelTransfer']},
        {'type': 'context', 'id': 'home', 'question': null},
        {'type': 'dictation', 'commands': null}
    ]);
    first.send({'type': 'error', 'message': 'Could not import PicoHear'});
    await assert.rejects(loading, {'message': 'Could not import PicoHear'});
    assert.deepEqual(events, [['state', {'state': 'loading', 'message': 'Loading the speech model'}]]);

    // The failed worker is ended, and its later messages ignored - the next load tries again
    assert.equal(first.terminated, true);
    first.send({'type': 'error', 'message': 'Could not import PicoHear'});
    voice.setContext('help');
    assert.equal(events.length, 1);
    const again = voice.load();
    assert.notEqual(again, loading);
    assert.equal(browser.workers.length, 2);
    assert.deepEqual(browser.workers[1].messages[1], {'type': 'context', 'id': 'help', 'question': null});

    // The worker's module doesn't load - an error event, not a message
    assert.equal(browser.workers[1].fail(), true);
    await assert.rejects(again, {'message': /^Could not start the voice commands' worker \(worker\.js, from file:.*\/lib\/voice\.js\)$/});
    assert.equal(browser.workers[1].terminated, true);
    assert.equal(browser.workers[1].fail(), true);

    // Loaded, a worker message error is an event - and so is an error the worker didn't catch (hearing the audio)
    const loaded = voice.load();
    browser.workers[2].send({'type': 'loaded', 'ms': 1500});
    await loaded;
    events.length = 0;
    browser.workers[2].send({'type': 'error', 'message': 'oops'});
    assert.equal(browser.workers[2].fail('Uncaught Error: no audio'), true);
    assert.deepEqual(events, [
        ['error', {'code': 'worker', 'message': 'oops'}], ['error', {'code': 'worker', 'message': 'Uncaught Error: no audio'}]
    ]);
    assert.equal(browser.workers[2].terminated, false);
    assert.equal(voice.load(), loaded);
});


test('listening - the microphone, its audio to the worker, and the state', async () => {
    const voice = new VoiceCommands(COMMANDS);
    const events = record(voice);
    const {context} = await start(voice);
    assert.deepEqual(browser.constraints, [
        {'audio': {'channelCount': 1, 'echoCancellation': true, 'noiseSuppression': false, 'autoGainControl': false}}
    ]);
    assert.equal(voice.listening, true);
    assert(browser.modules[0].endsWith('/lib/capture.js'));
    const [channel] = browser.channels;
    assert.deepEqual(worker().messages.at(-1), {'type': 'start', 'port': channel.port2, 'sampleRate': 48000});
    assert.deepEqual(browser.nodes[0].messages, [[channel.port1, [channel.port1]]]);
    assert.deepEqual(context.connected, [['source', 'voice-capture'], ['mute', 'destination']]);
    assert.equal(context.mute.gain.value, 0);
    assert.deepEqual(events.at(-1), ['state', {
        'state': 'listening', 'message': 'Listening to Desk Mic (the model ready in 1.5 s)', 'microphone': 'Desk Mic',
        'deviceId': 'desk'
    }]);

    // Started already
    await voice.start();
    assert.equal(browser.constraints.length, 1);
});


test('the microphone - muted, unmuted, its audio suspended, disconnected', async () => {
    const voice = new VoiceCommands(COMMANDS);
    const {track, context} = await start(voice);
    const events = record(voice);
    track.dispatchEvent(new Event('mute'));
    track.dispatchEvent(new Event('unmute'));
    for (const state of ['suspended', 'running', 'closed', 'interrupted']) {
        context.state = state;
        context.dispatchEvent(new Event('statechange'));
    }
    assert.equal(context.resumed, 2);
    track.dispatchEvent(new Event('ended'));
    assert.equal(voice.listening, false);
    assert.equal(track.stopped, true);
    assert.equal(context.state, 'closed');
    assert.deepEqual(events, [
        ['error', {'code': 'muted', 'message': 'Desk Mic stopped sending audio'}],
        ['state', {'state': 'listening', 'message': 'Listening to Desk Mic', 'microphone': 'Desk Mic', 'deviceId': 'desk'}],
        ['state', {'state': 'off', 'message': 'Off'}],
        ['error', {'code': 'disconnected', 'message': 'Desk Mic disconnected - choose a microphone and turn voice on again'}]
    ]);
    assert.deepEqual(worker().messages.at(-1), {'type': 'stop'});

    // An old microphone's events are ignored
    events.length = 0;
    for (const type of ['mute', 'unmute', 'ended']) {
        track.dispatchEvent(new Event(type));
    }
    context.state = 'suspended';
    context.dispatchEvent(new Event('statechange'));
    assert.deepEqual(events, []);
    assert.equal(context.resumed, 2);
});


test('listening fails - an insecure page, no permission, or the model', async () => {
    const voice = new VoiceCommands(COMMANDS);
    const events = record(voice);
    globalThis.navigator.mediaDevices = undefined;
    await voice.start();
    assert.deepEqual(events, [
        ['state', {'state': 'off', 'message': 'Off'}],
        ['error', {
            'code': 'insecure', 'message': 'The microphone needs a secure page - HTTPS, or localhost on this computer (not site.test)'
        }]
    ]);

    globalThis.navigator.mediaDevices = mediaDevices;
    events.length = 0;
    browser.getUserMedia = () => Promise.reject(Object.assign(new Error('Permission denied'), {'name': 'NotAllowedError'}));
    await voice.start();
    assert.deepEqual(events.at(-1), ['error', {'code': 'denied', 'message': 'Permission denied'}]);

    // The model doesn't load - one error, and the next start tries again
    events.length = 0;
    const {track, stream} = microphone();
    browser.getUserMedia = () => Promise.resolve(stream);
    const starting = voice.start();
    await flush();
    worker().send({'type': 'error', 'message': 'Could not import PicoHear'});
    worker().send({'type': 'error', 'message': 'Could not import PicoHear'});
    await starting;
    assert.deepEqual(events.map(([type, detail]) => [type, detail.code, detail.message]), [
        ['state', undefined, 'Loading the speech model'],
        ['state', undefined, 'Off'],
        ['error', 'load', 'Could not import PicoHear']
    ]);
    assert.equal(browser.contexts.at(-1).state, 'closed');
    assert.equal(track.stopped, true);
    await start(voice);
    assert.equal(voice.listening, true);
    assert.equal(browser.workers.length, 2);
});


test('started twice - one microphone; stopped while asking for it - none', async () => {
    const voice = new VoiceCommands(COMMANDS);
    const streams = [];
    let granted = null;
    browser.getUserMedia = () => new Promise((resolve) => {
        const {track, stream} = microphone();
        streams.push(track);
        granted = () => resolve(stream);
    });

    // Twice while asking - the same start
    const events = record(voice);
    const starting = voice.start();
    assert.equal(voice.start(), starting);
    assert.equal(streams.length, 1);

    // Stopped while asking - the microphone, once given, is let go
    voice.stop();
    granted();
    await starting;
    assert.deepEqual(streams.map((track) => track.stopped), [true]);
    assert.equal(voice.listening, false);
    assert.equal(browser.contexts.length, 0);
    assert.deepEqual(events.map(([type, detail]) => [type, detail.state]), [['state', 'off']]);

    // Stopped and started again while the first is loading - the first gives way
    const first = voice.start();
    granted();
    await flush();
    voice.stop();
    const second = voice.start();
    assert.notEqual(second, first);
    granted();
    await flush();
    worker().send({'type': 'loaded', 'ms': 1500});
    await Promise.all([first, second]);
    assert.equal(voice.listening, true);
    assert.deepEqual(streams.map((track) => track.stopped), [true, true, false]);
    assert.deepEqual(browser.contexts.map((context) => context.state), ['closed', 'running']);
    await voice.start();
    assert.equal(browser.contexts.length, 2);

    // A failed start after it was stopped says nothing
    voice.stop();
    events.length = 0;
    browser.getUserMedia = () => Promise.reject(new Error('Permission denied'));
    const denied = voice.start();
    voice.stop();
    await denied;
    assert.deepEqual(events.map(([type]) => type), ['state']);
});


test('the chosen microphone - and the default when it is gone', async () => {
    for (const name of ['OverconstrainedError', 'NotFoundError']) {
        const voice = new VoiceCommands(COMMANDS, {'deviceId': 'usb'});
        const {stream} = microphone('', 'default');
        browser.constraints = [];
        browser.getUserMedia = (constraints) => {
            browser.constraints.push(constraints);
            if (constraints.audio.deviceId !== undefined) {
                return Promise.reject(Object.assign(new Error('gone'), {name}));
            }
            return Promise.resolve(stream);
        };
        const events = record(voice);
        const starting = voice.start();
        await flush();
        worker().send({'type': 'loaded', 'ms': 1500});
        await starting;
        assert.deepEqual(browser.constraints.map(({audio}) => audio.deviceId ?? null), [{'exact': 'usb'}, null]);
        assert.equal(voice.deviceId, null);
        assert.equal(events.at(-1)[1].message, 'Listening to the microphone (the model ready in 1.5 s)');
    }

    // Another error with the chosen microphone
    const voice = new VoiceCommands(COMMANDS, {'deviceId': 'usb'});
    const events = record(voice);
    browser.getUserMedia = () => Promise.reject(Object.assign(new Error('busy'), {'name': 'NotReadableError'}));
    await voice.start();
    assert.deepEqual(events.at(-1), ['error', {'code': 'microphone', 'message': 'busy'}]);
    assert.equal(voice.deviceId, 'usb');
});


test('stopped while starting - the capture module is loading', async () => {
    const voice = new VoiceCommands(COMMANDS);
    let added = null;
    browser.addModule = () => new Promise((resolve) => {
        added = resolve;
    });
    const {track, stream} = microphone();
    browser.getUserMedia = () => Promise.resolve(stream);
    const events = record(voice);
    const starting = voice.start();
    await flush();
    worker().send({'type': 'loaded', 'ms': 1500});
    await flush();

    // Unmuted before listening - nothing to say
    track.dispatchEvent(new Event('unmute'));
    voice.stop();
    added();
    await starting;
    assert.equal(voice.listening, false);
    assert.deepEqual(events.map(([type, detail]) => [type, detail.state]), [['state', 'loading'], ['state', 'off']]);
});


test('the worker\'s messages - transcripts act, and other messages are events', async () => {
    const voice = new VoiceCommands(COMMANDS);
    await start(voice);
    const events = record(voice);
    const match = {'id': 'home', 'exact': true, 'values': {}};
    worker().send({'type': 'transcript', 'text': 'go home', match, 'acted': true, 'dictation': null, 'ms': 30});
    worker().send({'type': 'transcript', 'text': 'hmm', 'match': null, 'acted': false, 'dictation': null, 'ms': 20});
    worker().send({'type': 'level', 'level': -40, 'noise': -60, 'speaking': false});
    worker().send({'type': 'speech'});
    worker().send({'type': 'loaded', 'ms': 1500});
    worker().send({'type': 'error', 'message': 'oops'});
    assert.deepEqual(events, [
        ['transcript', {'text': 'go home', match, 'acted': true, 'dictation': null, 'ms': 30}],
        ['choice', {'id': 'home', 'values': {}, 'source': 'voice', 'exact': true, 'text': 'go home', 'ms': 30}],
        ['transcript', {'text': 'hmm', 'match': null, 'acted': false, 'dictation': null, 'ms': 20}],
        ['level', {'level': -40, 'noise': -60, 'speaking': false}],
        ['speech', {}],
        ['error', {'code': 'worker', 'message': 'oops'}]
    ]);

    // Heard as listening stopped - too late to act
    voice.stop();
    events.length = 0;
    worker().send({'type': 'transcript', 'text': 'go home', match, 'acted': true, 'dictation': null, 'ms': 30});
    assert.deepEqual(events, []);
});


test('questions - answered, answered from a button, help, another command, and no answer in time', async () => {
    mock.timers.enable({'apis': ['setTimeout']});
    try {
        const voice = new VoiceCommands(COMMANDS);
        await start(voice);
        const events = record(voice);

        // Answered by voice - help leaves it open (and says the question's help)
        const asked = voice.ask('yesNo');
        assert.equal(voice.question, 'yesNo');
        assert.equal(voice.help(), 'You can say yes or no.');
        assert.deepEqual(worker().messages.at(-1), {'type': 'context', 'id': null, 'question': 'yesNo'});
        heard('help');
        heard('yes');
        assert.deepEqual(await asked, choice('yes'));
        assert.deepEqual(events.filter(([type]) => type !== 'transcript'), [
            ['question', {'id': 'yesNo', 'open': true, 'answer': null}],
            ['choice', choice('help')],
            ['answer', {...choice('yes'), 'question': 'yesNo'}],
            ['question', {'id': 'yesNo', 'open': false, 'answer': 'yes'}]
        ]);
        assert.deepEqual(worker().messages.at(-1), {'type': 'context', 'id': null, 'question': null});

        // From a button - not another question's answer, a command, or nothing; and no question to answer
        const clicked = voice.ask('yesNo');
        for (const id of ['payeeAnswer', 'home', 'nope']) {
            assert.throws(() => voice.answer(id), new Error(`VoiceCommands: "${id}" isn't an answer to the question "yesNo"`));
        }
        assert.equal(voice.question, 'yesNo');
        assert.equal(voice.answer('no'), true);
        assert.deepEqual(await clicked, {'id': 'no', 'values': {}, 'source': 'click'});
        assert.equal(voice.answer('no'), false);
        assert.equal(voice.answer('nope'), false);

        // A question is one of the commands' - not a command, an answer, or nothing (and the open one stays open)
        const open = voice.ask('toWhom');
        for (const id of ['home', 'yes', 'nope', null]) {
            assert.throws(() => voice.ask(id), new Error(`VoiceCommands: "${id}" isn't a question`));
        }
        assert.equal(voice.question, 'toWhom');
        voice.cancel();
        assert.equal(await open, null);

        // Another command closes it, without an answer
        events.length = 0;
        const other = voice.ask('yesNo');
        heard('home');
        assert.equal(await other, null);
        assert.deepEqual(events.map(([type]) => type), ['question', 'transcript', 'question', 'choice']);

        // No answer in time - the timeout starts once the question is said
        let said = null;
        const timed = voice.ask('yesNo', {'timeout': 1000, 'after': new Promise((resolve) => {
            said = resolve;
        })});
        await flush();
        mock.timers.tick(5000);
        assert.notEqual(voice.question, null);
        said();
        await flush();
        mock.timers.tick(999);
        assert.notEqual(voice.question, null);
        mock.timers.tick(1);
        assert.equal(await timed, null);

        // Said with an error, the question still times out; a new question replaces it
        const failed = voice.ask('yesNo', {'timeout': 1000, 'after': Promise.reject(new Error('no speech'))});
        await flush();
        mock.timers.tick(1000);
        assert.equal(await failed, null);
        let firstSaid = null;
        const first = voice.ask('yesNo', {'after': new Promise((resolve) => {
            firstSaid = resolve;
        })});
        const second = voice.ask('toWhom', {'timeout': 1000});
        assert.equal(await first, null);
        firstSaid();
        await flush();
        mock.timers.tick(1000);
        assert.equal(await second, null);

        // An answer heard as its question closed does nothing - and doesn't close the next question
        events.length = 0;
        const next = voice.ask('toWhom');
        heard('yes');
        assert.equal(voice.question, 'toWhom');
        voice.cancel();
        assert.equal(await next, null);
        heard('no');
        assert.deepEqual(
            events.filter(([type]) => type !== 'transcript').map(([type, detail]) => [type, detail.open]),
            [['question', true], ['question', false]]
        );

        // Stopping closes the question
        const stopped = voice.ask('yesNo');
        voice.stop();
        assert.equal(await stopped, null);
    } finally {
        mock.timers.reset();
    }
});


test('dictation - its text, typed, a command, help, a filler, no text in time, and with a question', async () => {
    mock.timers.enable({'apis': ['setTimeout']});
    try {
        const voice = new VoiceCommands(COMMANDS);
        await start(voice);
        const events = record(voice);
        const {messages} = worker();

        // Its text, by voice - no timeout by default; a transcript with no dictation (a filler) leaves it open
        const dictated = voice.dictate({'commands': ['home']});
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': ['home']});
        await flush();
        mock.timers.tick(60000);
        worker().send({'type': 'transcript', 'text': 'hmm', 'match': null, 'acted': false, 'dictation': null, 'ms': 20});
        assert.equal(voice.dictating, true);
        worker().send({
            'type': 'transcript', 'text': 'why is the sky blue', 'match': null, 'acted': false, 'dictation': 'why is the sky blue',
            'seconds': 1.5, 'ms': 80
        });
        assert.deepEqual(await dictated, {'text': 'why is the sky blue', 'source': 'voice', 'seconds': 1.5, 'ms': 80});
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': null});
        assert.deepEqual(events.filter(([type]) => type === 'dictation'), [
            ['dictation', {'open': true, 'text': null}],
            ['dictation', {'open': false, 'text': 'why is the sky blue'}]
        ]);

        // Its commands are commands (and the open one stays open)
        const open = voice.dictate();
        assert.throws(
            () => voice.dictate({'commands': ['home', 'stop', 'yesNo']}),
            new Error('VoiceCommands: the dictation commands "stop", "yesNo" aren\'t commands')
        );
        assert.equal(voice.dictating, true);
        voice.cancel();
        assert.equal(await open, null);

        // Typed - and no dictation to give text to
        const typed = voice.dictate();
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': []});
        assert.equal(voice.answerDictation('hello'), true);
        assert.deepEqual(await typed, {'text': 'hello', 'source': 'click'});
        assert.equal(voice.answerDictation('hello'), false);
        assert.equal(voice.dictating, false);

        // Help leaves it open; another command closes it, without text
        events.length = 0;
        const commanded = voice.dictate({'commands': ['help', 'home']});
        heard('help');
        assert.equal(voice.dictating, true);
        heard('home');
        assert.equal(await commanded, null);
        const types = events.filter(([type]) => type !== 'transcript').map(([type]) => type);
        assert.deepEqual(types, ['dictation', 'choice', 'dictation', 'choice']);

        // No text in time - the timeout starts once it's said, and restarts after the page speaks
        let said = null;
        const timed = voice.dictate({'timeout': 1000, 'after': new Promise((resolve) => {
            said = resolve;
        })});
        await flush();
        mock.timers.tick(5000);
        assert.equal(voice.dictating, true);
        said();
        await flush();
        const speech = voice.speaking('Go ahead', Promise.resolve());
        mock.timers.tick(1000);
        assert.equal(voice.dictating, true);
        await flush();
        mock.timers.tick(250);
        await speech;
        mock.timers.tick(999);
        assert.equal(voice.dictating, true);
        mock.timers.tick(1);
        assert.equal(await timed, null);

        // A question closes it, and it closes a question; an earlier one said doesn't restart the timeout
        let firstSaid = null;
        const first = voice.dictate({'timeout': 1000, 'after': new Promise((resolve) => {
            firstSaid = resolve;
        })});
        const question = voice.ask('yesNo');
        assert.equal(await first, null);
        firstSaid();
        await flush();
        const second = voice.dictate();
        assert.equal(await question, null);
        assert.equal(voice.question, null);

        // Stopping closes it
        voice.stop();
        assert.equal(await second, null);
    } finally {
        mock.timers.reset();
    }
});


test('speaking - barge-in, or the microphone held; a question waits until she is done', async () => {
    mock.timers.enable({'apis': ['setTimeout']});
    try {
        // Before the worker - nothing to tell it
        const quiet = new VoiceCommands(COMMANDS);
        quiet.setContext('home');
        const spoken = quiet.speaking('Hello', Promise.resolve());
        await flush();
        mock.timers.tick(250);
        await spoken;
        assert.equal(browser.workers.length, 0);

        const voice = new VoiceCommands(COMMANDS);
        await start(voice);
        const {messages} = worker();
        messages.length = 0;

        // Barge-in - her words, until 250 ms after she's done
        let done = null;
        const speech = voice.speaking('Shall I send it?', new Promise((resolve) => {
            done = resolve;
        }));
        assert.deepEqual(messages, [{'type': 'saying', 'text': 'Shall I send it?'}]);
        done();
        await flush();
        mock.timers.tick(249);
        assert.equal(messages.length, 1);
        mock.timers.tick(1);
        await speech;
        assert.deepEqual(messages.at(-1), {'type': 'saying', 'text': null});

        // A question asked while she speaks waits for her to finish (its timeout restarts), even if her speech fails
        const asked = voice.ask('yesNo', {'timeout': 1000});
        await flush();
        const failing = voice.speaking('Yes or no?', Promise.reject(new Error('no audio')));
        mock.timers.tick(1000);
        assert.notEqual(voice.question, null);
        await flush();
        mock.timers.tick(250);
        await failing;
        mock.timers.tick(999);
        assert.notEqual(voice.question, null);
        mock.timers.tick(1);
        assert.equal(await asked, null);

        // A question asked as she speaks, said at once, waits for her to finish
        const speaking = voice.speaking('Yes or no?', new Promise((resolve) => {
            done = resolve;
        }));
        const meanwhile = voice.ask('yesNo', {'timeout': 1000});
        await flush();
        mock.timers.tick(5000);
        assert.notEqual(voice.question, null);
        done();
        await flush();
        mock.timers.tick(250);
        await speaking;
        mock.timers.tick(1000);
        assert.equal(await meanwhile, null);

        // Her next words end the last's; without barge-in, the microphone is held
        messages.length = 0;
        voice.bargeIn = false;
        const first = voice.speaking('One', Promise.resolve());
        const second = voice.speaking('Two', Promise.resolve());
        await flush();
        mock.timers.tick(250);
        await Promise.all([first, second]);
        assert.deepEqual(messages, [
            {'type': 'hold', 'on': true}, {'type': 'hold', 'on': false}, {'type': 'hold', 'on': true}, {'type': 'hold', 'on': false}
        ]);

        // Speaking as it loads - the worker is told
        const late = new VoiceCommands(COMMANDS);
        let lateDone = null;
        const lateSpeech = late.speaking('Hello there', new Promise((resolve) => {
            lateDone = resolve;
        }));
        late.load();
        assert.deepEqual(worker().messages.at(-1), {'type': 'saying', 'text': 'Hello there'});
        lateDone();
        await flush();
        mock.timers.tick(250);
        await lateSpeech;
        assert.deepEqual(worker().messages.at(-1), {'type': 'saying', 'text': null});
    } finally {
        mock.timers.reset();
    }
});
