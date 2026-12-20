// Tests of the hearing (lib/hearing.js) - PicoHear's network once, and two decoders - with a fake PicoHear
// usage: node --test test/testHearing.js
import * as picohear from 'picohear';
import {Hearing} from '../lib/hearing.js';
import assert from 'node:assert/strict';
import compiled from '../lib/commands.js';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';


// A fake PicoHear module - what it was asked to do, and decoders that say which they are
function fakePicohear(calls) {
    return {
        'Hearer': class {
            constructor(model) {
                this.calls = calls;
                calls.push(['network', model]);
            }

            logProbs(frames, count) {
                this.calls.push(['logProbs', count]);
                return `probs of ${count}`;
            }
        },
        'parseWords': (bytes) => ({'words': bytes}),
        'addWords': (words, added) => ({...words, added}),
        'Decoder': class {
            constructor(words) {
                this.words = words;
                this.expected = null;
            }

            expect(model) {
                this.expected = model;
            }

            decode(logProbs) {
                return [this.expected === null ? 'general' : `commands with ${this.words.added.join(' ')}`, logProbs];
            }
        },
        'logMel': (audio) => ({'frames': audio, 'count': audio.length}),
        'writtenText': (text) => `"${text}"`
    };
}


test('the hearing - favoring the commands, or free speech; an utterance heard both ways runs the network once', () => {
    const calls = [];
    const hearing = new Hearing(fakePicohear(calls), 'model', 'words', {'words': ['bet'], 'pairs': []});
    assert.deepEqual(calls, [['network', 'model']]);
    assert.deepEqual(hearing.general.words, {'words': 'words'});

    // The same utterance both ways - the network once
    const audio = new Float32Array(3);
    assert.equal(hearing.transcribe(audio), '"commands with bet probs of 3"');
    assert.equal(hearing.dictate(audio), '"general probs of 3"');
    assert.deepEqual(calls.slice(1), [['logProbs', 3]]);

    // Another utterance - the network again
    assert.equal(hearing.dictate(new Float32Array(5)), '"general probs of 5"');
    assert.deepEqual(calls.slice(1), [['logProbs', 3], ['logProbs', 5]]);
});


test('the hearing, with PicoHear - a second of quiet is heard as nothing, both ways', () => {
    const model = new URL('../node_modules/picohear/model/', import.meta.url);
    const hearing = new Hearing(
        picohear, readFileSync(new URL('picohear.safetensors', model)), readFileSync(new URL('words.bin', model)), compiled.expect
    );
    const quiet = new Float32Array(16000);
    assert.equal(hearing.transcribe(quiet), '');
    assert.equal(hearing.dictate(quiet), '');
});
