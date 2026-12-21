// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Read a 16-bit PCM mono WAV file as float samples
import {readFileSync} from 'node:fs';

export function readWav(path) {
    const buffer = readFileSync(path);
    let offset = 12;
    let rate = 0;
    while (buffer.toString('ascii', offset, offset + 4) !== 'data') {
        if (buffer.toString('ascii', offset, offset + 4) === 'fmt ') {
            rate = buffer.readUInt32LE(offset + 12);
        }
        offset += 8 + buffer.readUInt32LE(offset + 4);
    }
    if (rate !== 16000) {
        throw new Error(`${path}: expected 16 kHz, got ${rate}`);
    }
    const samples = new Float32Array(buffer.readUInt32LE(offset + 4) / 2);
    for (let ix = 0; ix < samples.length; ix++) {
        samples[ix] = buffer.readInt16LE(offset + 8 + 2 * ix) / 32768;
    }
    return samples;
}
