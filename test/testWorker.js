// Tests of the voice command worker (lib/worker.js) - its messages, with PicoHear's real network and word files from a
// fake fetch, and a fake audio port
// usage: node --test test/testWorker.js
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';


const MODEL = new URL('../node_modules/picohear/model/', import.meta.url);
const files = {
    'https://test/picohear.safetensors': new Uint8Array(readFileSync(new URL('picohear.safetensors', MODEL))),
    'https://test/words.bin': new Uint8Array(readFileSync(new URL('words.bin', MODEL)))
};
const urls = {
    'picohearUrl': new URL('../node_modules/picohear/lib/index.js', import.meta.url).href,
    'modelUrl': 'https://test/picohear.safetensors',
    'wordsUrl': 'https://test/words.bin',
    'commandsUrl': new URL('../lib/commands.js', import.meta.url).href
};

// A file's response, in 256 KB chunks - with its Content-Length unless sized is false; a missing file is a 404
function response(url, sized) {
    const bytes = files[url];
    if (bytes === undefined) {
        return new Response('Not found', {'status': 404});
    }
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 262144) {
        chunks.push(bytes.slice(offset, offset + 262144));
    }
    const body = new ReadableStream({
        'pull': (controller) => {
            if (chunks.length > 0) {
                controller.enqueue(chunks.shift());
            } else {
                controller.close();
            }
        }
    });
    return new Response(body, {'headers': sized ? {'Content-Length': String(bytes.length)} : {}});
}


test('the worker - loading, listening, the context, holding, saying, dictation, and stopping', async () => {
    const messages = [];
    const original = {'postMessage': globalThis.postMessage, 'fetch': globalThis.fetch};
    globalThis.postMessage = (message) => messages.push(message);
    let sized = null;
    globalThis.fetch = (url) => Promise.resolve(response(url, sized(url)));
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

        // A file that won't load, and the other's size unknown (a total of 0)
        sized = () => false;
        await send({'type': 'load', ...urls, 'wordsUrl': 'https://test/missing.bin'});
        await new Promise((resolve) => {
            // The other file finishes loading
            setTimeout(resolve, 50);
        });
        const failed = take();
        assert.deepEqual(failed.filter((message) => message.type === 'error'), [
            {'type': 'error', 'message': 'Could not load https://test/missing.bin (404)'}
        ]);
        assert(failed.filter((message) => message.type === 'progress').every((message) => message.total === 0));

        // Loading - the progress, both files' sizes known, then the commands; held while it loads
        sized = () => true;
        const loading = send({'type': 'load', ...urls});
        const held = send({'type': 'hold', 'on': true});
        await loading;
        await held;
        const loaded = take();
        const progress = loaded.filter((message) => message.type === 'progress');
        const total = files[urls.modelUrl].length + files[urls.wordsUrl].length;
        assert(progress.length >= 8);
        assert(progress.every((message) => message.total === total));
        assert.equal(progress.at(-1).loaded, total);
        const {type, bytes, commands} = loaded.at(-1);
        assert.equal(type, 'loaded');
        assert.equal(bytes, total);
        assert.deepEqual(commands[0], {'id': 'home', 'parent': null});

        // Held while it loaded - the microphone's audio is ignored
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
        globalThis.fetch = original.fetch;
        delete globalThis.onmessage;
    }
});
