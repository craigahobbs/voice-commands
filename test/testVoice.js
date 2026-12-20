// Tests of voice commands for a web page (lib/voice.js), in a fake browser - its worker, microphone, and audio
// usage: node --test test/testVoice.js
import {after, before, beforeEach, mock, test} from 'node:test';
import {VoiceCommands} from '../lib/voice.js';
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

    // The worker's module doesn't load - true if the event's default (logging it) is prevented
    fail() {
        let prevented = false;
        this.onerror({'preventDefault': () => {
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
        return {...this.node('mute'), 'gain': {'value': 1}};
    }
}

class FakeAudioWorkletNode {
    constructor(context, name) {
        this.name = name;
        this.messages = [];
        this.port = {'postMessage': (...args) => this.messages.push(args)};
        this.connect = (node) => node;
    }
}

class FakeMessageChannel {
    constructor() {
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
        'workers': [], 'contexts': [], 'devices': [], 'constraints': [], 'modules': [],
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

// The events a VoiceCommands dispatches - [type, detail]
function record(voice) {
    const events = [];
    for (const type of ['state', 'progress', 'level', 'speech', 'transcript', 'choice', 'error', 'question', 'answer', 'dictation']) {
        voice.addEventListener(type, ({detail}) => events.push([type, detail]));
    }
    return events;
}

// The commands the worker loaded - the bank's, in part
const COMMANDS = [
    {'id': 'home', 'parent': null}, {'id': 'help', 'parent': null}, {'id': 'yes', 'parent': 'yesNo'}, {'id': 'no', 'parent': 'yesNo'}
];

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
    voice.worker.send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
    await starting;
    return {track, 'context': browser.contexts.at(-1)};
}


test('the options - the commands relative to the page, and PicoHear beside the library', () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
    assert.equal(voice.options.commandsUrl, 'https://site.test/app/lib/commands.js');
    assert(voice.options.picohearUrl.endsWith('/node_modules/picohear/lib/index.js'));
    assert(voice.options.modelUrl.endsWith('/node_modules/picohear/model/picohear.safetensors'));
    assert(voice.options.wordsUrl.endsWith('/node_modules/picohear/model/words.bin'));
    assert.deepEqual([voice.bargeIn, voice.echoCancellation, voice.deviceId, voice.listening], [true, true, null, false]);

    const custom = new VoiceCommands({
        'commandsUrl': '/c.js', 'bargeIn': false, 'echoCancellation': false, 'deviceId': 'usb', 'picohearUrl': 'p', 'modelUrl': 'm',
        'wordsUrl': 'w'
    });
    assert.deepEqual(custom.options, {'commandsUrl': 'https://site.test/c.js', 'picohearUrl': 'p', 'modelUrl': 'm', 'wordsUrl': 'w'});
    assert.deepEqual([custom.bargeIn, custom.echoCancellation, custom.deviceId], [false, false, 'usb']);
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


test('loading - once, with the context; the progress, and an error', async () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'picohearUrl': 'p', 'modelUrl': 'm', 'wordsUrl': 'w'});
    const events = record(voice);
    voice.setContext('home');
    const loading = voice.load();
    assert.equal(voice.load(), loading);
    assert.equal(browser.workers.length, 1);
    const [worker] = browser.workers;
    assert(worker.url.endsWith('/lib/worker.js'));
    assert.deepEqual(worker.options, {'type': 'module'});
    assert.deepEqual(worker.messages, [
        {'type': 'load', 'commandsUrl': 'https://site.test/app/lib/commands.js', 'picohearUrl': 'p', 'modelUrl': 'm', 'wordsUrl': 'w'},
        {'type': 'context', 'id': 'home', 'question': null},
        {'type': 'dictation', 'commands': null}
    ]);
    worker.send({'type': 'progress', 'loaded': 10, 'total': 100});
    worker.send({'type': 'error', 'message': 'Could not load m (404)'});
    await assert.rejects(loading, {'message': 'Could not load m (404)'});
    assert.deepEqual(events, [
        ['state', {'state': 'loading', 'message': 'Loading the speech model'}],
        ['progress', {'type': 'progress', 'loaded': 10, 'total': 100}]
    ]);

    // The failed worker is ended, and its later messages ignored - the next load tries again
    assert.equal(worker.terminated, true);
    assert.equal(voice.worker, null);
    worker.send({'type': 'error', 'message': 'Could not load m (404)'});
    voice.setContext('help');
    assert.equal(events.length, 2);
    const again = voice.load();
    assert.notEqual(again, loading);
    assert.equal(browser.workers.length, 2);
    assert.deepEqual(browser.workers[1].messages[1], {'type': 'context', 'id': 'help', 'question': null});

    // The worker's module doesn't load - an error event, not a message
    assert.equal(browser.workers[1].fail(), true);
    await assert.rejects(again, {'message': /^Could not start the voice commands' worker \(.*\/lib\/worker\.js\)$/});
    assert.equal(browser.workers[1].terminated, true);
    assert.equal(browser.workers[1].fail(), true);

    // Loaded, a worker message error is an event
    const loaded = voice.load();
    browser.workers[2].send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
    await loaded;
    events.length = 0;
    browser.workers[2].send({'type': 'error', 'message': 'oops'});
    assert.equal(browser.workers[2].fail(), true);
    assert.deepEqual(events, [['error', {'type': 'error', 'message': 'oops'}]]);
    assert.equal(voice.load(), loaded);
});


test('listening - the microphone, its audio to the worker, and the state', async () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
    const events = record(voice);
    const {context} = await start(voice);
    assert.deepEqual(browser.constraints, [
        {'audio': {'channelCount': 1, 'echoCancellation': true, 'noiseSuppression': false, 'autoGainControl': false}}
    ]);
    assert.equal(voice.listening, true);
    assert.deepEqual(voice.parents, new Map(COMMANDS.map(({id, parent}) => [id, parent])));
    assert(browser.modules[0].endsWith('/lib/capture.js'));
    assert.deepEqual(voice.worker.messages.at(-1), {'type': 'start', 'port': voice.audio.channel.port2, 'sampleRate': 48000});
    assert.deepEqual(voice.audio.node.messages, [[voice.audio.channel.port1, [voice.audio.channel.port1]]]);
    assert.deepEqual(context.connected, [['source', 'voice-capture'], ['mute', 'destination']]);
    assert.equal(voice.audio.mute.gain.value, 0);
    assert.deepEqual(events.at(-1), ['state', {
        'state': 'listening', 'message': 'Listening to Desk Mic (model 2.0 MB, ready in 1.5 s)', 'microphone': 'Desk Mic',
        'deviceId': 'desk'
    }]);

    // Started already
    await voice.start();
    assert.equal(browser.constraints.length, 1);
});


test('the microphone - muted, unmuted, its audio suspended, disconnected', async () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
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
        ['error', {'message': 'Desk Mic stopped sending audio'}],
        ['state', {'state': 'listening', 'message': 'Listening to Desk Mic', 'microphone': 'Desk Mic', 'deviceId': 'desk'}],
        ['state', {'state': 'off', 'message': 'Off'}],
        ['error', {'message': 'Desk Mic disconnected - choose a microphone and turn voice on again'}]
    ]);
    assert.deepEqual(voice.worker.messages.at(-1), {'type': 'stop'});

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
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
    const events = record(voice);
    globalThis.navigator.mediaDevices = undefined;
    await voice.start();
    assert.deepEqual(events, [
        ['state', {'state': 'off', 'message': 'Off'}],
        ['error', {'message': 'The microphone needs a secure page - HTTPS, or localhost on this computer (not site.test)'}]
    ]);

    globalThis.navigator.mediaDevices = mediaDevices;
    events.length = 0;
    browser.getUserMedia = () => Promise.reject(Object.assign(new Error('Permission denied'), {'name': 'NotAllowedError'}));
    await voice.start();
    assert.deepEqual(events.at(-1), ['error', {'message': 'Permission denied'}]);

    // The model doesn't load - one error, and the next start tries again
    events.length = 0;
    const {track, stream} = microphone();
    browser.getUserMedia = () => Promise.resolve(stream);
    const starting = voice.start();
    await flush();
    voice.worker.send({'type': 'error', 'message': 'Could not load words.bin (404)'});
    voice.worker?.send({'type': 'error', 'message': 'Could not load words.bin (404)'});
    await starting;
    assert.deepEqual(events.map(([type, detail]) => [type, detail.message]), [
        ['state', 'Loading the speech model'],
        ['state', 'Off'],
        ['error', 'Could not load words.bin (404)']
    ]);
    assert.equal(voice.audio, null);
    assert.equal(track.stopped, true);
    await start(voice);
    assert.equal(voice.listening, true);
    assert.equal(browser.workers.length, 2);
});


test('started twice - one microphone; stopped while asking for it - none', async () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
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
    voice.worker.send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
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
        const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'deviceId': 'usb'});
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
        voice.worker.send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
        await starting;
        assert.deepEqual(browser.constraints.map(({audio}) => audio.deviceId ?? null), [{'exact': 'usb'}, null]);
        assert.equal(voice.deviceId, null);
        assert.equal(events.at(-1)[1].message, 'Listening to the microphone (model 2.0 MB, ready in 1.5 s)');
    }

    // Another error with the chosen microphone
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'deviceId': 'usb'});
    const events = record(voice);
    browser.getUserMedia = () => Promise.reject(Object.assign(new Error('busy'), {'name': 'NotReadableError'}));
    await voice.start();
    assert.deepEqual(events.at(-1), ['error', {'message': 'busy'}]);
    assert.equal(voice.deviceId, 'usb');
});


test('stopped while starting - the capture module is loading', async () => {
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
    let added = null;
    browser.addModule = () => new Promise((resolve) => {
        added = resolve;
    });
    const {track, stream} = microphone();
    browser.getUserMedia = () => Promise.resolve(stream);
    const events = record(voice);
    const starting = voice.start();
    await flush();
    voice.worker.send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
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
    const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
    await start(voice);
    const events = record(voice);
    const match = {'id': 'home', 'exact': true, 'values': {}};
    voice.worker.send({'type': 'transcript', 'text': 'go home', match, 'acted': true, 'dictation': null, 'ms': 30});
    voice.worker.send({'type': 'transcript', 'text': 'hmm', 'match': null, 'acted': false, 'dictation': null, 'ms': 20});
    voice.worker.send({'type': 'level', 'level': -40, 'noise': -60, 'speaking': false});
    voice.worker.send({'type': 'speech'});
    voice.worker.send({'type': 'loaded', 'bytes': 2e6, 'ms': 1500, 'commands': COMMANDS});
    voice.worker.send({'type': 'error', 'message': 'oops'});
    assert.deepEqual(events.map(([type]) => type), ['transcript', 'choice', 'transcript', 'level', 'speech', 'error']);
    assert.deepEqual(events[1][1], {'id': 'home', 'values': {}, 'source': 'voice', 'exact': true, 'text': 'go home', 'ms': 30});

    // Heard as listening stopped - too late to act
    voice.stop();
    events.length = 0;
    voice.worker.send({'type': 'transcript', 'text': 'go home', match, 'acted': true, 'dictation': null, 'ms': 30});
    assert.deepEqual(events, []);
});


test('questions - answered, answered from a button, help, another command, and no answer in time', async () => {
    mock.timers.enable({'apis': ['setTimeout']});
    try {
        const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
        await start(voice);
        const events = record(voice);

        // Answered by voice - help leaves it open
        const asked = voice.ask('yesNo');
        assert.deepEqual(voice.worker.messages.at(-1), {'type': 'context', 'id': null, 'question': 'yesNo'});
        voice.act({'id': 'help', 'values': {}, 'source': 'voice'});
        voice.act({'id': 'yes', 'values': {}, 'source': 'voice'});
        assert.deepEqual(await asked, {'id': 'yes', 'values': {}, 'source': 'voice'});
        assert.deepEqual(events, [
            ['question', {'id': 'yesNo', 'open': true, 'answer': null}],
            ['choice', {'id': 'help', 'values': {}, 'source': 'voice'}],
            ['answer', {'id': 'yes', 'values': {}, 'source': 'voice', 'question': 'yesNo'}],
            ['question', {'id': 'yesNo', 'open': false, 'answer': 'yes'}]
        ]);
        assert.deepEqual(voice.worker.messages.at(-1), {'type': 'context', 'id': null, 'question': null});

        // From a button - and no question to answer
        const clicked = voice.ask('yesNo');
        assert.equal(voice.answer('no'), true);
        assert.deepEqual(await clicked, {'id': 'no', 'values': {}, 'source': 'click'});
        assert.equal(voice.answer('no'), false);

        // Another command closes it, without an answer
        events.length = 0;
        const other = voice.ask('yesNo');
        voice.act({'id': 'home', 'values': {}, 'source': 'voice'});
        assert.equal(await other, null);
        assert.deepEqual(events.map(([type]) => type), ['question', 'question', 'choice']);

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
        voice.act({'id': 'yes', 'values': {}, 'source': 'voice'});
        assert.equal(voice.question.id, 'toWhom');
        voice.closeQuestion(null);
        assert.equal(await next, null);
        voice.act({'id': 'no', 'values': {}, 'source': 'voice'});
        assert.deepEqual(events.map(([type, detail]) => [type, detail.open]), [['question', true], ['question', false]]);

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
        const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
        await start(voice);
        const events = record(voice);
        const {messages} = voice.worker;

        // Its text, by voice - no timeout by default; a transcript with no dictation (a filler) leaves it open
        const dictated = voice.dictate({'commands': ['home']});
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': ['home']});
        await flush();
        mock.timers.tick(60000);
        voice.worker.send({'type': 'transcript', 'text': 'hmm', 'match': null, 'acted': false, 'dictation': null, 'ms': 20});
        assert.notEqual(voice.dictating, null);
        voice.worker.send({
            'type': 'transcript', 'text': 'why is the sky blue', 'match': null, 'acted': false, 'dictation': 'why is the sky blue',
            'seconds': 1.5, 'ms': 80
        });
        assert.deepEqual(await dictated, {'text': 'why is the sky blue', 'source': 'voice', 'seconds': 1.5, 'ms': 80});
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': null});
        assert.deepEqual(events.filter(([type]) => type === 'dictation'), [
            ['dictation', {'open': true, 'text': null}],
            ['dictation', {'open': false, 'text': 'why is the sky blue'}]
        ]);

        // Typed - and no dictation to give text to
        const typed = voice.dictate();
        assert.deepEqual(messages.at(-1), {'type': 'dictation', 'commands': []});
        assert.equal(voice.dictation('hello'), true);
        assert.deepEqual(await typed, {'text': 'hello', 'source': 'click'});
        assert.equal(voice.dictation('hello'), false);

        // Help leaves it open; another command closes it, without text
        events.length = 0;
        const commanded = voice.dictate({'commands': ['help', 'home']});
        voice.act({'id': 'help', 'values': {}, 'source': 'voice'});
        assert.notEqual(voice.dictating, null);
        voice.act({'id': 'home', 'values': {}, 'source': 'voice'});
        assert.equal(await commanded, null);
        assert.deepEqual(events.map(([type]) => type), ['dictation', 'choice', 'dictation', 'choice']);

        // No text in time - the timeout starts once it's said, and restarts after the page speaks
        let said = null;
        const timed = voice.dictate({'timeout': 1000, 'after': new Promise((resolve) => {
            said = resolve;
        })});
        await flush();
        mock.timers.tick(5000);
        assert.notEqual(voice.dictating, null);
        said();
        await flush();
        const speech = voice.speaking('Go ahead', Promise.resolve());
        mock.timers.tick(1000);
        assert.notEqual(voice.dictating, null);
        await flush();
        mock.timers.tick(250);
        await speech;
        mock.timers.tick(999);
        assert.notEqual(voice.dictating, null);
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
        const quiet = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
        quiet.setContext('home');
        const spoken = quiet.speaking('Hello', Promise.resolve());
        await flush();
        mock.timers.tick(250);
        await spoken;
        assert.equal(quiet.speech, null);

        const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
        await start(voice);
        const {messages} = voice.worker;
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
        const late = new VoiceCommands({'commandsUrl': 'lib/commands.js'});
        let lateDone = null;
        const lateSpeech = late.speaking('Hello there', new Promise((resolve) => {
            lateDone = resolve;
        }));
        late.load();
        assert.deepEqual(late.worker.messages.at(-1), {'type': 'saying', 'text': 'Hello there'});
        lateDone();
        await flush();
        mock.timers.tick(250);
        await lateSpeech;
        assert.deepEqual(late.worker.messages.at(-1), {'type': 'saying', 'text': null});
    } finally {
        mock.timers.reset();
    }
});
