// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of the microphone capture audio worklet (lib/capture.js), with a fake worklet scope
// usage: node --test test/testCapture.js
import assert from 'node:assert/strict';
import {test} from 'node:test';


test('the capture worklet sends 2048-sample blocks to its target, once it has one', async () => {
    const registered = {};
    globalThis.AudioWorkletProcessor = class {
        constructor() {
            this.port = {'onmessage': null};
        }
    };
    globalThis.registerProcessor = (name, processor) => {
        registered[name] = processor;
    };
    try {
        await import('../lib/capture.js');
    } finally {
        delete globalThis.AudioWorkletProcessor;
        delete globalThis.registerProcessor;
    }
    const {'voice-capture': VoiceCapture} = registered;
    const capture = new VoiceCapture();

    // No target yet, and no input
    assert.equal(capture.process([[new Float32Array(128).fill(1)]]), true);
    assert.equal(capture.process([]), true);
    assert.equal(capture.process([[]]), true);

    // The target - each full block, with its buffer transferred
    const sent = [];
    capture.port.onmessage({'data': {'postMessage': (block, transfer) => sent.push({block, transfer})}});
    for (let ix = 0; ix < 20; ix++) {
        capture.process([[Float32Array.from({'length': 128}, (unused, jx) => ix * 128 + jx)]]);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].block.length, 2048);
    assert.equal(sent[0].block[2047], 2047);
    assert.deepEqual(sent[0].transfer, [sent[0].block.buffer]);
    assert.equal(capture.length, 512);
    assert.equal(capture.block[0], 2048);
});
