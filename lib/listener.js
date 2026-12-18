// Listening - 16 kHz microphone audio in, each utterance's choices and transcript out. This is the voice command worker's
// pipeline (lib/worker.js), apart from the worker so the tests can run it: it detects speech, streams it to the encoder,
// and when the speech ends, chooses and transcribes.
//
// While the page speaks, the microphone can hear it - echo cancellation takes out most of it, but not always all. An
// utterance that overlaps the page's speech is marked (overlap: true in its choices - the page waits for its
// transcript), and the page's words are taken out of its transcript: match and filler are for the rest (match is the
// exact match of the longest run of the user's words that matches one), and echo is the words taken out (or null).
//
// Messages (to post):
//   {type: 'level', level, noise, speaking} - dBFS
//   {type: 'speech'} - speech started
//   {type: 'choices', choices: [{id, probability, values}], none, rows, seconds, overlap, ms} - speech ended
//   {type: 'transcript', text, match, filler, echo, commandWords, words, ms} - what the model heard (it follows the
//     choices), the command it matches ({id, exact, values} or null), whether it's only a filler sound ("hmm"), the page's
//     own words taken out, and how many of its words begin a command's phrase (of how many)
import {VoiceDetector, audioLevel} from './audio.js';
import {isFiller, removeEcho} from './chooser.js';

export const SAMPLE_RATE = 16000;
const FRAME = 320;
const PREROLL_FRAMES = 15;
const CHUNK_FRAMES = 5;
const MAX_SECONDS = 6;

// While the page speaks, speech must be this much louder (dB) - so its echo, if any, isn't speech
const SAYING_RAISE = 10;


export class Listener {
    constructor(model, chooser, {boost = 100, sayingRaise = SAYING_RAISE, post}) {
        this.model = model;
        this.chooser = chooser;
        this.boost = boost;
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
        this.pending = [];
        this.transcription = null;
        this.speechFrames = 0;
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
        if (text !== null && this.transcription !== null) {
            this.overlap.push(text);
        }
    }

    // Audio: split into 20 ms frames, detect speech, and stream speech to the encoder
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
                this.transcription = this.model.transcription();
                this.pending = [...this.preroll, frame];
                this.preroll = [];
                this.speechFrames = this.pending.length;
                this.overlap = this.said === null ? [] : [this.said];
                this.post({'type': 'speech'});
            } else if (this.transcription !== null) {
                this.pending.push(frame);
                this.speechFrames++;
                if (state === 'end' || this.speechFrames * FRAME >= MAX_SECONDS * SAMPLE_RATE) {
                    this.finish();
                } else if (this.pending.length >= CHUNK_FRAMES) {
                    this.transcription.push(concat(this.pending));
                    this.pending = [];
                }
            }
        }
        this.leftover = samples.slice(offset);
    }

    // Speech ended: finish the encoder, choose, then transcribe
    finish() {
        const {model, chooser, transcription, overlap} = this;
        const start = performance.now();
        transcription.push(concat(this.pending));
        transcription.finish();
        const result = chooser.choose(model, transcription, {'boost': this.boost});
        const seconds = transcription.samples / SAMPLE_RATE;
        this.post({'type': 'choices', ...result, seconds, 'overlap': overlap.length > 0, 'ms': performance.now() - start});
        const transcribeStart = performance.now();
        const {tokens} = model.decode(transcription, 64);
        const text = model.detokenize(tokens);
        const {'text': rest, parts, echo} = overlap.length > 0 ? removeEcho(text, overlap.join(' ')) : {text, 'parts': null, 'echo': null};
        const wordCount = (part) => part.split(/\s+/).filter((word) => /\w/.test(word)).length;
        const commandWords = echo === null ? wordCount(model.detokenize(tokens.slice(0, chooser.commandStart(tokens) + 1))) : 0;
        this.post({
            'type': 'transcript', text, 'match': echo === null ? chooser.matchText(rest) : chooser.matchWithin(parts, overlap.join(' ')), 'filler': isFiller(rest), echo,
            commandWords, 'words': wordCount(rest),
            'ms': performance.now() - transcribeStart
        });
        this.transcription = null;
        this.pending = [];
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
