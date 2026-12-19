// Tests of the audio utilities (lib/audio.js) - resampling, levels, and voice activity detection
// usage: node --test test/testAudio.js
import {Resampler, VoiceDetector, audioLevel} from '../lib/audio.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';


const sine = (length, rate, frequency, amplitude = 0.5) =>
    Float32Array.from({length}, (unused, ix) => amplitude * Math.sin(2 * Math.PI * frequency * ix / rate));


test('resampling 48 kHz to 16 kHz - a third of the samples, streamed in any blocks, a tone kept and a high one removed', () => {
    const input = sine(48000, 48000, 440);
    const whole = new Resampler(48000).process(input);
    const resampler = new Resampler(48000);
    const blocks = [];
    for (let offset = 0; offset < input.length; offset += 2048) {
        blocks.push(...resampler.process(input.subarray(offset, offset + 2048)));
    }
    assert.deepEqual(Float32Array.from(blocks), whole);
    assert(Math.abs(whole.length - 16000) <= 8);
    assert(Math.abs(audioLevel(whole.subarray(100, 15000)) - audioLevel(input)) < 0.5);
    const high = new Resampler(48000).process(sine(48000, 48000, 12000));
    assert(audioLevel(high.subarray(100, 15000)) < -40);
});


test('resampling 8 kHz up to 16 kHz', () => {
    const output = new Resampler(8000).process(sine(8000, 8000, 300));
    assert(Math.abs(output.length - 16000) <= 16);
    assert.equal(new Resampler(8000).process(new Float32Array(0)).length, 0);
});


test('the level of samples, in dBFS', () => {
    assert.equal(audioLevel(new Float32Array(0)), -100);
    assert.equal(audioLevel(new Float32Array(320)), -100);
    assert.equal(audioLevel(new Float32Array(320).fill(1e-9)), -100);
    assert.equal(audioLevel(new Float32Array(320).fill(1)), 0);
    assert(Math.abs(audioLevel(new Float32Array(320).fill(0.1)) + 20) < 1e-6);
});


test('voice activity - speech starts after a few loud frames, and ends after a quiet stretch', () => {
    const quiet = new Float32Array(320).fill(0.001);
    const loud = new Float32Array(320).fill(0.1);
    const detector = new VoiceDetector({'startFrames': 2, 'endFrames': 3});
    const run = (frame, count) => Array.from({'length': count}, () => detector.process(frame));
    assert.deepEqual(run(quiet, 3), ['silence', 'silence', 'silence']);
    assert.deepEqual(run(loud, 3), ['silence', 'start', 'speech']);
    assert.deepEqual(run(quiet, 4), ['speech', 'speech', 'end', 'silence']);

    // Raised (while the page speaks), the same speech is not speech
    detector.raise = 40;
    assert.deepEqual(run(loud, 3), ['silence', 'silence', 'silence']);
    detector.raise = 0;

    // Reset in speech
    run(loud, 2);
    assert.equal(detector.speaking, true);
    detector.reset();
    assert.equal(detector.speaking, false);
    assert.equal(detector.count, 0);
});


test('voice activity - the noise floor rises slowly under a steady sound', () => {
    const detector = new VoiceDetector();
    detector.process(new Float32Array(320).fill(0.001));
    const floor = detector.noise;
    detector.process(new Float32Array(320).fill(0.01));
    assert(Math.abs(detector.noise - floor - 0.04) < 1e-9);
});
