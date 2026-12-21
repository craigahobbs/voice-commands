// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Tests of the audio utilities (lib/audio.js) - resampling, levels, and voice activity detection
// usage: node --test test/testAudio.js
import {VoiceDetector, audioLevel} from '../lib/audio.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';


const sine = (length, rate, frequency, amplitude = 0.5) =>
    Float32Array.from({length}, (unused, ix) => amplitude * Math.sin(2 * Math.PI * frequency * ix / rate));


test('the level of samples, in dBFS', () => {
    assert.equal(audioLevel(new Float32Array(0)), -100);
    assert.equal(audioLevel(new Float32Array(320)), -100);
    assert.equal(audioLevel(new Float32Array(320).fill(1e-9)), -100);
    assert.equal(audioLevel(new Float32Array(320).fill(1)), 0);
    assert(Math.abs(audioLevel(new Float32Array(320).fill(0.1)) + 20) < 1e-6);
});


// A 20 ms frame of a tone (whole cycles, so its frames join smoothly) - and of a 1 kHz tone that fades in and out (a
// sound that ends abruptly rings in the detector's high-pass filter, into the next frame)
const toneFrame = (frequency, amplitude) => sine(320, 16000, frequency, amplitude);
const burstFrame = (amplitude) => toneFrame(1000, amplitude).map((sample, ix) => sample * Math.sin(Math.PI * ix / 320) ** 2);


test('voice activity - speech starts after a few loud frames, and ends after a quiet stretch', () => {
    const quiet = toneFrame(1000, 0.001);
    const loud = burstFrame(0.1);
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


test('voice activity - a click doesn\'t break the quiet stretch that ends speech, and speech does', () => {
    const quiet = toneFrame(1000, 0.001);
    const loud = burstFrame(0.1);
    const detector = new VoiceDetector({'startFrames': 2, 'endFrames': 5});
    const run = (frame, count) => Array.from({'length': count}, () => detector.process(frame));
    run(quiet, 3);
    assert.deepEqual(run(loud, 3), ['silence', 'start', 'speech']);

    // A click - two loud frames - in the quiet stretch: speech ends on time
    assert.deepEqual([...run(quiet, 2), ...run(loud, 2), ...run(quiet, 2)], ['speech', 'speech', 'speech', 'speech', 'end', 'silence']);

    // Speech - three loud frames - in the quiet stretch: it starts again
    run(loud, 2);
    assert.deepEqual([...run(quiet, 2), ...run(loud, 3), ...run(quiet, 5)], [
        'speech', 'speech', 'speech', 'speech', 'speech', 'speech', 'speech', 'speech', 'speech', 'end'
    ]);
});


test('voice activity - rumble and hum below 150 Hz aren\'t speech', () => {
    const quiet = toneFrame(1000, 0.001);
    const detector = new VoiceDetector({'startFrames': 2});
    const run = (frame, count) => Array.from({'length': count}, () => detector.process(frame));
    run(quiet, 3);

    // Hum (50 Hz), 20 dB louder than the quiet sound - its level is of the sound above 150 Hz
    const hum = toneFrame(50, 0.01);
    assert.deepEqual(run(hum, 4), ['silence', 'silence', 'silence', 'silence']);
    assert(detector.level < audioLevel(hum) - 15);

    // The same level above 150 Hz is speech
    assert.deepEqual(run(toneFrame(1000, 0.01), 2), ['silence', 'start']);
});


test('voice activity - the noise floor rises slowly under a steady sound', () => {
    const detector = new VoiceDetector();
    detector.process(toneFrame(1000, 0.001));
    const floor = detector.noise;
    detector.process(toneFrame(1000, 0.01));
    assert(Math.abs(detector.noise - floor - 0.04) < 1e-9);
});
