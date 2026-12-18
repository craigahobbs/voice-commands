// Listening - 16 kHz microphone audio in, each utterance's transcript out. This is the voice command worker's pipeline
// (lib/worker.js), apart from the worker so the tests can run it: it detects speech, and when the speech ends, hears it
// (PicoHear's transcribe) and matches what it heard to the active commands.
//
// While the page speaks, the microphone can hear it - echo cancellation takes out most of it, but not always all. The
// page's words are taken out of the transcript of an utterance that overlaps its speech: match and filler are for the
// rest (match is the exact match of the longest run of the user's words that matches one), and echo is the words taken
// out (or null).
//
// The page acts on the match - unless it's a filler sound ("hmm"), and if the page's words were taken out, only on an
// exact match.
//
// Messages (to post):
//   {type: 'level', level, noise, speaking} - dBFS
//   {type: 'speech'} - speech started
//   {type: 'transcript', text, match, filler, echo, acted, commandWords, words, seconds, ms} - speech ended: what was
//     heard, the command it matches ({id, exact, values} or null), whether it's only a filler sound ("hmm"), the page's
//     own words taken out, whether the page acts on the match, how many of its words begin like a command's phrase (of
//     how many), the speech's length, and the time it took to hear
import {VoiceDetector, audioLevel} from './audio.js';
import {isFiller, removeEcho} from './chooser.js';

export const SAMPLE_RATE = 16000;
const FRAME = 320;
const PREROLL_FRAMES = 15;
const MAX_SECONDS = 6;

// While the page speaks, speech must be this much louder (dB) - so its echo, if any, isn't speech
const SAYING_RAISE = 10;


export class Listener {
    // hearer - a PicoHear (or anything with its transcribe), chooser - a CommandChooser
    constructor(hearer, chooser, {sayingRaise = SAYING_RAISE, post}) {
        this.hearer = hearer;
        this.chooser = chooser;
        this.sayingRaise = sayingRaise;
        this.post = post;
        this.detector = new VoiceDetector();
        this.holding = false;
        this.said = null;
        this.levelFrames = 0;
        this.reset();
    }

    reset() {
        this.leftover = new Float32Array(0);
        this.preroll = [];
        this.speech = null;
        this.overlap = [];
        this.detector.reset();
    }

    // Ignore the microphone (on), dropping any speech in progress
    hold(on) {
        this.holding = on;
        this.reset();
    }

    // The page's words while it speaks, or null when it's done
    saying(text) {
        this.said = text;
        this.detector.raise = text === null ? 0 : this.sayingRaise;
        if (text !== null && this.speech !== null) {
            this.overlap.push(text);
        }
    }

    // Audio: split into 20 ms frames, detect speech, and keep it until it ends
    process(audio) {
        if (this.holding) {
            return;
        }
        const samples = new Float32Array(this.leftover.length + audio.length);
        samples.set(this.leftover);
        samples.set(audio, this.leftover.length);
        let offset = 0;
        for (; offset + FRAME <= samples.length; offset += FRAME) {
            const frame = samples.slice(offset, offset + FRAME);
            const state = this.detector.process(frame);
            if (++this.levelFrames % 5 === 0) {
                this.post({'type': 'level', 'level': audioLevel(frame), 'noise': this.detector.noise, 'speaking': state !== 'silence'});
            }
            if (state === 'silence') {
                this.preroll.push(frame);
                if (this.preroll.length > PREROLL_FRAMES) {
                    this.preroll.shift();
                }
            } else if (state === 'start') {
                this.speech = [...this.preroll, frame];
                this.preroll = [];
                this.overlap = this.said === null ? [] : [this.said];
                this.post({'type': 'speech'});
            } else if (this.speech !== null) {
                this.speech.push(frame);
                if (state === 'end' || this.speech.length * FRAME >= MAX_SECONDS * SAMPLE_RATE) {
                    this.finish();
                }
            }
        }
        this.leftover = samples.slice(offset);
    }

    // Speech ended: hear it, and match what was heard
    finish() {
        const {chooser, overlap} = this;
        const start = performance.now();
        const audio = concat(this.speech);
        const text = this.hearer.transcribe(audio);
        const said = overlap.join(' ');
        const {'text': rest, parts, echo} = overlap.length > 0 ? removeEcho(text, said) : {text, 'parts': null, 'echo': null};
        const match = echo === null ? chooser.matchText(rest) : chooser.matchWithin(parts, said);
        const filler = isFiller(rest);
        this.post({
            'type': 'transcript', text, match, filler, echo, 'acted': match !== null && !filler && (echo === null || match.exact),
            'commandWords': echo === null ? chooser.commandStart(rest) : 0, 'words': rest.split(' ').filter((word) => word !== '').length,
            'seconds': audio.length / SAMPLE_RATE, 'ms': performance.now() - start
        });
        this.speech = null;
        this.overlap = [];
        this.detector.reset();
    }
}


function concat(frames) {
    const out = new Float32Array(frames.reduce((total, frame) => total + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
        out.set(frame, offset);
        offset += frame.length;
    }
    return out;
}
