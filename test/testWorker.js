// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of the voice command worker (lib/worker.js) - its messages, with PicoHear (its model built in) and a fake audio
// port
// usage: node --test test/testWorker.js
import assert from 'node:assert/strict';
import commands from '../demo/commands.js';
import {test} from 'node:test';


test('the worker - loading, listening, the context, holding, saying, dictation, and stopping', async () => {
    const messages = [];
    const original = {'postMessage': globalThis.postMessage};
    globalThis.postMessage = (message) => messages.push(message);
    try {
        await import('../lib/worker.js');
        const send = (data) => globalThis.onmessage({data});
        const take = () => messages.splice(0);

        // Before loading: stop, hold, saying, and an unknown message do nothing; start fails
        await send({'type': 'stop'});
        await send({'type': 'hold', 'on': true});
        await send({'type': 'saying', 'text': 'Hello'});
        await send({'type': 'unknown'});
        assert.deepEqual(take(), []);
        await send({'type': 'start', 'port': {'close': () => null}, 'sampleRate': 48000});
        assert.deepEqual(take().map((message) => message.type), ['error']);

        // PicoHear doesn't import
        const missing = new URL('../build/missing/picohear.js', import.meta.url).href;
        await send({'type': 'load', commands, 'picohear': missing, 'stopCommands': []});
        const [failed] = take();
        const help = '(a page without a bundler maps "picohear" in its import map)';
        assert.equal(failed.type, 'error');
        assert(failed.message.startsWith('Could not import PicoHear - ') && failed.message.includes('missing'));
        assert(failed.message.endsWith(help));

        // Loading - PicoHear by name (a bundler's); held while it loads
        const loading = send({'type': 'load', commands, 'picohear': null, 'stopCommands': ['cancelTransfer']});
        const held = send({'type': 'hold', 'on': true});
        await loading;
        await held;
        const [loaded] = take();
        assert.equal(loaded.type, 'loaded');
        assert.equal(typeof loaded.ms, 'number');

        // ... and by the page's URL for it
        await send({'type': 'load', commands, 'picohear': import.meta.resolve('picohear'), 'stopCommands': []});
        assert.deepEqual(take().map((message) => message.type), ['loaded']);
        await send({'type': 'hold', 'on': true});

        // Held - the microphone's audio is ignored
        const heldPort = {'close': () => null, 'onmessage': null};
        await send({'type': 'start', 'port': heldPort, 'sampleRate': 16000});
        for (let ix = 0; ix < 10; ix++) {
            heldPort.onmessage({'data': new Float32Array(2048)});
        }
        assert.deepEqual(take(), []);

        // The context, with and without a question; holding, saying, and dictation
        await send({'type': 'context', 'id': 'transfer', 'question': 'howMuch'});
        await send({'type': 'context', 'id': 'home'});
        await send({'type': 'hold', 'on': false});
        await send({'type': 'saying', 'text': null});
        await send({'type': 'dictation', 'commands': ['help']});
        await send({'type': 'dictation', 'commands': null});
        assert.deepEqual(take(), []);

        // Listening - 48 kHz audio blocks from the port, resampled; a new start closes the old port
        const closed = [];
        const port = {'close': () => closed.push('first'), 'onmessage': null};
        await send({'type': 'start', port, 'sampleRate': 48000});
        for (let ix = 0; ix < 10; ix++) {
            port.onmessage({'data': new Float32Array(2048)});
        }
        assert.deepEqual([...new Set(take().map((message) => message.type))], ['level']);
        await send({'type': 'start', 'port': {'close': () => closed.push('second'), 'onmessage': null}, 'sampleRate': 16000});
        assert.deepEqual(closed, ['first']);

        // Stopping closes the port
        await send({'type': 'stop'});
        assert.deepEqual(closed, ['first', 'second']);
        await send({'type': 'stop'});
        assert.deepEqual(take(), []);
    } finally {
        globalThis.postMessage = original.postMessage;
        delete globalThis.onmessage;
    }
});
