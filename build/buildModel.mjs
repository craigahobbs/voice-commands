// Build the web app's model files from Moonshine streaming tiny on Hugging Face (a pinned revision):
//   model/moonshine-tiny-int8.safetensors - int8 weights with a float16 scale per block of 32 weights (like llama.cpp
//       Q8_0). The encoder's audio front end (embedder) stays float16 - it is small, and int8 there costs accuracy.
//   model/moonshine-tiny.json - the config and tokenizer pieces
// The download is kept in build/download (the command compiler and the reference check use it, too).
//
// usage: node build/buildModel.mjs
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseSafetensors} from '../lib/moonshine.js';

const REPOSITORY = 'moonshine-ai/moonshine-streaming-tiny';
const REVISION = 'f8e9dfd8c562c257c151a907b7b7f2fe8ff8511a';
const MODEL_SHA256 = '0ab3443dabd95a4afb35f0a26155428c03b7c3c450fa6923ffdac4510ba3d040';
const FILES = [
    'config.json', 'generation_config.json', 'preprocessor_config.json', 'processor_config.json',
    'special_tokens_map.json', 'tokenizer_config.json', 'tokenizer.json', 'model.safetensors'
];
const BLOCK = 32;
const root = new URL('..', import.meta.url).pathname;
const download = `${root}build/download`;


// Download the model files
mkdirSync(download, {'recursive': true});
for (const file of FILES) {
    if (!existsSync(`${download}/${file}`)) {
        console.log(`Downloading ${REPOSITORY} ${file}`);
        const response = await fetch(`https://huggingface.co/${REPOSITORY}/resolve/${REVISION}/${file}`);
        if (!response.ok) {
            throw new Error(`Could not download ${file} (${response.status})`);
        }
        writeFileSync(`${download}/${file}`, Buffer.from(await response.arrayBuffer()));
    }
}
const modelFile = readFileSync(`${download}/model.safetensors`);
const sha256 = createHash('sha256').update(modelFile).digest('hex');
if (sha256 !== MODEL_SHA256) {
    throw new Error(`model.safetensors has SHA-256 ${sha256}, expected ${MODEL_SHA256} - delete build/download and retry`);
}


// float32 to float16 bits, rounding to nearest even
const float32 = new Float32Array(1);
const bits32 = new Uint32Array(float32.buffer);
function floatToHalf(value) {
    float32[0] = value;
    const bits = bits32[0];
    const sign = (bits >>> 16) & 0x8000;
    const exponent = ((bits >>> 23) & 0xff) - 112;
    const mantissa = bits & 0x7fffff;
    if (exponent === 143) {
        return sign | 0x7c00 | (mantissa ? 0x200 : 0);
    }
    if (exponent <= 0) {
        const shift = 14 - exponent;
        if (shift > 24) {
            return sign;
        }
        const full = mantissa | 0x800000;
        let half = full >>> shift;
        const rest = full & ((1 << shift) - 1);
        const middle = 1 << (shift - 1);
        if (rest > middle || (rest === middle && (half & 1))) {
            half++;
        }
        return sign | half;
    }
    let half = sign | (exponent << 10) | (mantissa >>> 13);
    const rest = mantissa & 0x1fff;
    if (rest > 0x1000 || (rest === 0x1000 && (half & 1))) {
        half++;
    }
    return exponent >= 31 ? sign | 0x7c00 : half;
}

function halfToFloat(half) {
    const exponent = (half >> 10) & 0x1f;
    const fraction = half & 0x3ff;
    const magnitude = exponent === 0 ? fraction * 2 ** -24 : (1 + fraction / 1024) * 2 ** (exponent - 15);
    return half & 0x8000 ? -magnitude : magnitude;
}

const roundHalfEven = (value) => (Math.abs(value % 1) === 0.5 ? 2 * Math.round(value / 2) : Math.round(value));


// Quantize
const tensors = parseSafetensors(modelFile.buffer.slice(modelFile.byteOffset, modelFile.byteOffset + modelFile.length));
const out = [];
for (const [name, {shape, data}] of Object.entries(tensors)) {
    const size = data.length;
    if (/\.embedder\./.test(name) && shape.length >= 1) {
        out.push({name, shape, 'dtype': 'F16', 'data': Uint16Array.from(data, floatToHalf)});
    } else if (shape.length >= 2 && (size / shape[0]) % BLOCK === 0) {
        const quantized = new Int8Array(size);
        const scales = new Uint16Array(size / BLOCK);
        for (let block = 0; block < scales.length; block++) {
            let max = 0;
            for (let ix = block * BLOCK; ix < (block + 1) * BLOCK; ix++) {
                max = Math.max(max, Math.abs(data[ix]));
            }
            let scale = halfToFloat(floatToHalf(Math.fround(max / 127)));
            if (scale === 0) {
                scale = 1;
            }
            scales[block] = floatToHalf(scale);
            for (let ix = block * BLOCK; ix < (block + 1) * BLOCK; ix++) {
                quantized[ix] = Math.max(-127, Math.min(127, roundHalfEven(Math.fround(data[ix] / scale))));
            }
        }
        out.push({name, shape, 'dtype': 'I8', 'data': quantized});
        out.push({'name': `${name}.scale`, 'shape': [shape[0], size / shape[0] / BLOCK], 'dtype': 'F16', 'data': scales});
    } else {
        out.push({name, shape, 'dtype': 'F32', 'data': data});
    }
}


// Write the safetensors file - largest elements first, so every tensor is aligned
const itemSize = {'F32': 4, 'F16': 2, 'I8': 1};
out.sort((first, second) => itemSize[second.dtype] - itemSize[first.dtype] || (first.name < second.name ? -1 : 1));
const header = {};
let offset = 0;
for (const tensor of out) {
    header[tensor.name] = {'dtype': tensor.dtype, 'shape': tensor.shape, 'data_offsets': [offset, offset + tensor.data.byteLength]};
    offset += tensor.data.byteLength;
}
let headerText = JSON.stringify(header);
headerText += ' '.repeat((8 - (headerText.length % 8)) % 8);
const file = new Uint8Array(8 + headerText.length + offset);
new DataView(file.buffer).setBigUint64(0, BigInt(headerText.length), true);
file.set(new TextEncoder().encode(headerText), 8);
offset = 8 + headerText.length;
for (const tensor of out) {
    file.set(new Uint8Array(tensor.data.buffer, tensor.data.byteOffset, tensor.data.byteLength), offset);
    offset += tensor.data.byteLength;
}
mkdirSync(`${root}model`, {'recursive': true});
writeFileSync(`${root}model/moonshine-tiny-int8.safetensors`, file);


// The config and tokenizer pieces
const config = JSON.parse(readFileSync(`${download}/config.json`, 'utf8'));
const tokenizer = JSON.parse(readFileSync(`${download}/tokenizer.json`, 'utf8'));
const pieces = [];
for (const [piece, id] of Object.entries(tokenizer.model.vocab)) {
    pieces[id] = piece;
}
const special = [];
for (const added of tokenizer.added_tokens) {
    pieces[added.id] = added.content;
    if (added.special) {
        special.push(added.id);
    }
}
const keep = [
    'hidden_size', 'num_attention_heads', 'head_dim', 'num_hidden_layers', 'vocab_size', 'max_position_embeddings',
    'rope_parameters', 'decoder_start_token_id', 'eos_token_id'
];
const vocab = {
    'config': {
        ...Object.fromEntries(keep.map((key) => [key, config[key]])),
        'encoder_config': Object.fromEntries(['sample_rate', 'frame_ms', 'sliding_windows'].map((key) => [key, config.encoder_config[key]]))
    },
    pieces,
    special
};
writeFileSync(`${root}model/moonshine-tiny.json`, JSON.stringify(vocab));
console.log(`model/moonshine-tiny-int8.safetensors (${(file.length / 1e6).toFixed(1)} MB) and model/moonshine-tiny.json`);
