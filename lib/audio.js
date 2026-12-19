// Audio utilities for the voice worker: resampling and voice activity detection


// A streaming resampler (windowed-sinc low-pass interpolation) - e.g. 48 kHz microphone audio to 16 kHz
export class Resampler {
    constructor(inRate, outRate = 16000, halfWidth = 8) {
        this.step = inRate / outRate;
        this.width = Math.ceil(halfWidth * Math.max(1, this.step));
        this.buffer = new Float32Array(0);
        this.time = 0;

        // The kernel - a low-pass filter below the lower Nyquist frequency, sampled every 1/128 input sample
        const cutoff = 0.45 * Math.min(inRate, outRate) / inRate;
        this.resolution = 128;
        this.kernel = new Float32Array(2 * this.width * this.resolution + 1);
        for (let ix = 0; ix < this.kernel.length; ix++) {
            const distance = ix / this.resolution - this.width;
            const phase = 2 * cutoff * distance;
            const sinc = phase === 0 ? 1 : Math.sin(Math.PI * phase) / (Math.PI * phase);
            const window = 0.42 + 0.5 * Math.cos(Math.PI * distance / this.width) + 0.08 * Math.cos(2 * Math.PI * distance / this.width);
            this.kernel[ix] = 2 * cutoff * sinc * window;
        }
    }

    process(input) {
        const buffer = new Float32Array(this.buffer.length + input.length);
        buffer.set(this.buffer);
        buffer.set(input, this.buffer.length);
        const out = [];
        while (Math.floor(this.time) + this.width < buffer.length) {
            const center = Math.floor(this.time);
            const fraction = this.time - center;
            let sum = 0;
            for (let offset = 1 - this.width; offset <= this.width; offset++) {
                const index = center + offset;
                if (index >= 0) {
                    sum += buffer[index] * this.kernel[Math.round((offset - fraction + this.width) * this.resolution)];
                }
            }
            out.push(sum);
            this.time += this.step;
        }
        const drop = Math.max(0, Math.floor(this.time) - this.width);
        this.buffer = buffer.slice(drop);
        this.time -= drop;
        return Float32Array.from(out);
    }
}


// The RMS level of samples, in dBFS (-100 for silence)
export function audioLevel(samples) {
    let sum = 0;
    for (const sample of samples) {
        sum += sample * sample;
    }
    return samples.length && sum ? Math.max(-100, 10 * Math.log10(sum / samples.length)) : -100;
}


// An energy-based voice activity detector. It tracks the background noise floor and detects speech as frames louder
// than the floor by a threshold - a lower one once speech starts, so quiet sounds within speech don't end it. The floor
// starts at the first frame's level, drops at once to quieter frames, and rises slowly on every frame - speech or not -
// so a louder background (a fan, a far microphone) can't be mistaken for endless speech. process() returns "start",
// "speech", "end", or "silence". raise (dB) raises both thresholds - while the page speaks, so its echo isn't speech.
export class VoiceDetector {
    constructor({threshold = 12, holdThreshold = 6, minLevel = -55, startFrames = 4, endFrames = 25, rise = 0.04} = {}) {
        this.threshold = threshold;
        this.holdThreshold = holdThreshold;
        this.minLevel = minLevel;
        this.startFrames = startFrames;
        this.endFrames = endFrames;
        this.rise = rise;
        this.noise = Infinity;
        this.raise = 0;
        this.speaking = false;
        this.count = 0;
    }

    process(frame) {
        const level = audioLevel(frame);
        this.noise = level < this.noise ? level : this.noise + this.rise;
        const isSpeech = level > Math.max(this.noise + (this.speaking ? this.holdThreshold : this.threshold) + this.raise, this.minLevel);
        if (this.speaking) {
            this.count = isSpeech ? 0 : this.count + 1;
            if (this.count < this.endFrames) {
                return 'speech';
            }
            this.speaking = false;
            this.count = 0;
            return 'end';
        }
        this.count = isSpeech ? this.count + 1 : 0;
        if (this.count < this.startFrames) {
            return 'silence';
        }
        this.speaking = true;
        this.count = 0;
        return 'start';
    }

    reset() {
        this.speaking = false;
        this.count = 0;
    }
}
