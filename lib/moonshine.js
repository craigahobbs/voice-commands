// Moonshine v2 streaming speech recognition in plain JavaScript - no WebAssembly, no WebGPU
//
// The model is moonshine-streaming-tiny (https://huggingface.co/moonshine-ai/moonshine-streaming-tiny, MIT License).
// The encoder streams: audio is encoded as it arrives, so little work remains when speech ends.


// Parse a safetensors file's tensors (F32, F16, and I8)
export function parseSafetensors(buffer) {
    const bytes = new Uint8Array(buffer);
    const headerSize = Number(new DataView(buffer).getBigUint64(0, true));
    let headerText = '';
    for (let ix = 8; ix < 8 + headerSize; ix += 8192) {
        headerText += String.fromCharCode(...bytes.subarray(ix, Math.min(ix + 8192, 8 + headerSize)));
    }
    const tensors = {};
    for (const [name, info] of Object.entries(JSON.parse(headerText))) {
        if (name !== '__metadata__') {
            const [begin, end] = info.data_offsets;
            const offset = 8 + headerSize + begin;
            let data;
            if (info.dtype === 'F32') {
                data = new Float32Array(buffer, offset, (end - begin) / 4);
            } else if (info.dtype === 'F16') {
                data = halfToFloat(new Uint16Array(buffer, offset, (end - begin) / 2));
            } else if (info.dtype === 'I8') {
                data = new Int8Array(buffer, offset, end - begin);
            } else {
                throw new Error(`Unsupported tensor type ${info.dtype}`);
            }
            tensors[name] = {'shape': info.shape, data};
        }
    }
    return tensors;
}


function halfToFloat(half) {
    const out = new Float32Array(half.length);
    for (let ix = 0; ix < half.length; ix++) {
        const value = half[ix];
        const sign = value & 0x8000 ? -1 : 1;
        const exponent = (value >> 10) & 0x1f;
        const fraction = value & 0x3ff;
        if (exponent === 0) {
            out[ix] = sign * fraction * 2 ** -24;
        } else if (exponent === 31) {
            out[ix] = fraction ? NaN : sign * Infinity;
        } else {
            out[ix] = sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
        }
    }
    return out;
}


// out[outOffset + r * outDim + n] = bias[n] + x[xOffset + r * xStride, ...inDim] . w[n * inDim, ...inDim]
// Four rows by four outputs at a time - sixteen accumulators share each load. outDim must be a multiple of 8.
function matmul(out, outOffset, x, xOffset, xStride, rows, w, inDim, outDim, bias) {
    let row = 0;
    for (; row + 4 <= rows; row += 4) {
        const x0 = xOffset + row * xStride;
        const x1 = x0 + xStride;
        const x2 = x1 + xStride;
        const x3 = x2 + xStride;
        const p0 = outOffset + row * outDim;
        for (let n = 0; n < outDim; n += 4) {
            const w0 = n * inDim;
            const w1 = w0 + inDim;
            const w2 = w1 + inDim;
            const w3 = w2 + inDim;
            let a00 = 0, a01 = 0, a02 = 0, a03 = 0;
            let a10 = 0, a11 = 0, a12 = 0, a13 = 0;
            let a20 = 0, a21 = 0, a22 = 0, a23 = 0;
            let a30 = 0, a31 = 0, a32 = 0, a33 = 0;
            for (let k = 0; k < inDim; k++) {
                const v0 = x[x0 + k];
                const v1 = x[x1 + k];
                const v2 = x[x2 + k];
                const v3 = x[x3 + k];
                const u0 = w[w0 + k];
                const u1 = w[w1 + k];
                const u2 = w[w2 + k];
                const u3 = w[w3 + k];
                a00 += v0 * u0; a01 += v0 * u1; a02 += v0 * u2; a03 += v0 * u3;
                a10 += v1 * u0; a11 += v1 * u1; a12 += v1 * u2; a13 += v1 * u3;
                a20 += v2 * u0; a21 += v2 * u1; a22 += v2 * u2; a23 += v2 * u3;
                a30 += v3 * u0; a31 += v3 * u1; a32 += v3 * u2; a33 += v3 * u3;
            }
            let b0 = 0, b1 = 0, b2 = 0, b3 = 0;
            if (bias !== null) {
                b0 = bias[n]; b1 = bias[n + 1]; b2 = bias[n + 2]; b3 = bias[n + 3];
            }
            const q0 = p0 + n;
            const q1 = q0 + outDim;
            const q2 = q1 + outDim;
            const q3 = q2 + outDim;
            out[q0] = a00 + b0; out[q0 + 1] = a01 + b1; out[q0 + 2] = a02 + b2; out[q0 + 3] = a03 + b3;
            out[q1] = a10 + b0; out[q1 + 1] = a11 + b1; out[q1 + 2] = a12 + b2; out[q1 + 3] = a13 + b3;
            out[q2] = a20 + b0; out[q2 + 1] = a21 + b1; out[q2 + 2] = a22 + b2; out[q2 + 3] = a23 + b3;
            out[q3] = a30 + b0; out[q3 + 1] = a31 + b1; out[q3 + 2] = a32 + b2; out[q3 + 3] = a33 + b3;
        }
    }
    for (; row < rows; row++) {
        matvec(out, outOffset + row * outDim, x, xOffset + row * xStride, w, inDim, outDim, bias);
    }
}


// One row: eight outputs at a time
function matvec(out, outOffset, x, xOffset, w, inDim, outDim, bias) {
    for (let n = 0; n < outDim; n += 8) {
        const w0 = n * inDim;
        const w1 = w0 + inDim;
        const w2 = w1 + inDim;
        const w3 = w2 + inDim;
        const w4 = w3 + inDim;
        const w5 = w4 + inDim;
        const w6 = w5 + inDim;
        const w7 = w6 + inDim;
        let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0, a7 = 0;
        for (let k = 0; k < inDim; k++) {
            const v = x[xOffset + k];
            a0 += v * w[w0 + k];
            a1 += v * w[w1 + k];
            a2 += v * w[w2 + k];
            a3 += v * w[w3 + k];
            a4 += v * w[w4 + k];
            a5 += v * w[w5 + k];
            a6 += v * w[w6 + k];
            a7 += v * w[w7 + k];
        }
        if (bias !== null) {
            a0 += bias[n]; a1 += bias[n + 1]; a2 += bias[n + 2]; a3 += bias[n + 3];
            a4 += bias[n + 4]; a5 += bias[n + 5]; a6 += bias[n + 6]; a7 += bias[n + 7];
        }
        const o = outOffset + n;
        out[o] = a0; out[o + 1] = a1; out[o + 2] = a2; out[o + 3] = a3;
        out[o + 4] = a4; out[o + 5] = a5; out[o + 6] = a6; out[o + 7] = a7;
    }
}


// x rows (with a stride) times int8 weights (outDim x inDim) with a scale per block of 32 weights in each row - four rows
// by four outputs at a time, each block's sums scaled once
function matmulInt8(out, outOffset, x, xOffset, xStride, rows, w, scale, inDim, outDim, bias) {
    const blocks = inDim / BLOCK;
    let row = 0;
    for (; row + 4 <= rows; row += 4) {
        const x0 = xOffset + row * xStride;
        const x1 = x0 + xStride;
        const x2 = x1 + xStride;
        const x3 = x2 + xStride;
        const p0 = outOffset + row * outDim;
        for (let n = 0; n < outDim; n += 4) {
            const w0 = n * inDim;
            const w1 = w0 + inDim;
            const w2 = w1 + inDim;
            const w3 = w2 + inDim;
            const s0 = n * blocks;
            const s1 = s0 + blocks;
            const s2 = s1 + blocks;
            const s3 = s2 + blocks;
            let a00 = 0, a01 = 0, a02 = 0, a03 = 0;
            let a10 = 0, a11 = 0, a12 = 0, a13 = 0;
            let a20 = 0, a21 = 0, a22 = 0, a23 = 0;
            let a30 = 0, a31 = 0, a32 = 0, a33 = 0;
            for (let block = 0; block < blocks; block++) {
                let c00 = 0, c01 = 0, c02 = 0, c03 = 0;
                let c10 = 0, c11 = 0, c12 = 0, c13 = 0;
                let c20 = 0, c21 = 0, c22 = 0, c23 = 0;
                let c30 = 0, c31 = 0, c32 = 0, c33 = 0;
                const end = (block + 1) * BLOCK;
                for (let k = block * BLOCK; k < end; k++) {
                    const v0 = x[x0 + k];
                    const v1 = x[x1 + k];
                    const v2 = x[x2 + k];
                    const v3 = x[x3 + k];
                    const u0 = w[w0 + k];
                    const u1 = w[w1 + k];
                    const u2 = w[w2 + k];
                    const u3 = w[w3 + k];
                    c00 += v0 * u0; c01 += v0 * u1; c02 += v0 * u2; c03 += v0 * u3;
                    c10 += v1 * u0; c11 += v1 * u1; c12 += v1 * u2; c13 += v1 * u3;
                    c20 += v2 * u0; c21 += v2 * u1; c22 += v2 * u2; c23 += v2 * u3;
                    c30 += v3 * u0; c31 += v3 * u1; c32 += v3 * u2; c33 += v3 * u3;
                }
                const t0 = scale[s0 + block];
                const t1 = scale[s1 + block];
                const t2 = scale[s2 + block];
                const t3 = scale[s3 + block];
                a00 += c00 * t0; a01 += c01 * t1; a02 += c02 * t2; a03 += c03 * t3;
                a10 += c10 * t0; a11 += c11 * t1; a12 += c12 * t2; a13 += c13 * t3;
                a20 += c20 * t0; a21 += c21 * t1; a22 += c22 * t2; a23 += c23 * t3;
                a30 += c30 * t0; a31 += c31 * t1; a32 += c32 * t2; a33 += c33 * t3;
            }
            let b0 = 0, b1 = 0, b2 = 0, b3 = 0;
            if (bias !== null) {
                b0 = bias[n]; b1 = bias[n + 1]; b2 = bias[n + 2]; b3 = bias[n + 3];
            }
            const q0 = p0 + n;
            const q1 = q0 + outDim;
            const q2 = q1 + outDim;
            const q3 = q2 + outDim;
            out[q0] = a00 + b0; out[q0 + 1] = a01 + b1; out[q0 + 2] = a02 + b2; out[q0 + 3] = a03 + b3;
            out[q1] = a10 + b0; out[q1 + 1] = a11 + b1; out[q1 + 2] = a12 + b2; out[q1 + 3] = a13 + b3;
            out[q2] = a20 + b0; out[q2 + 1] = a21 + b1; out[q2 + 2] = a22 + b2; out[q2 + 3] = a23 + b3;
            out[q3] = a30 + b0; out[q3 + 1] = a31 + b1; out[q3 + 2] = a32 + b2; out[q3 + 3] = a33 + b3;
        }
    }
    for (; row < rows; row++) {
        matvecInt8(out, outOffset + row * outDim, x, xOffset + row * xStride, w, scale, inDim, outDim, bias);
    }
}


// One row times int8 weights: eight outputs at a time
function matvecInt8(out, outOffset, x, xOffset, w, scale, inDim, outDim, bias) {
    const blocks = inDim / BLOCK;
    for (let n = 0; n < outDim; n += 8) {
        const w0 = n * inDim;
        const s0 = n * blocks;
        let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0, a7 = 0;
        for (let block = 0; block < blocks; block++) {
            let c0 = 0, c1 = 0, c2 = 0, c3 = 0, c4 = 0, c5 = 0, c6 = 0, c7 = 0;
            const start = block * BLOCK;
            for (let k = start; k < start + BLOCK; k++) {
                const v = x[xOffset + k];
                const wk = w0 + k;
                c0 += v * w[wk];
                c1 += v * w[wk + inDim];
                c2 += v * w[wk + 2 * inDim];
                c3 += v * w[wk + 3 * inDim];
                c4 += v * w[wk + 4 * inDim];
                c5 += v * w[wk + 5 * inDim];
                c6 += v * w[wk + 6 * inDim];
                c7 += v * w[wk + 7 * inDim];
            }
            const s = s0 + block;
            a0 += c0 * scale[s];
            a1 += c1 * scale[s + blocks];
            a2 += c2 * scale[s + 2 * blocks];
            a3 += c3 * scale[s + 3 * blocks];
            a4 += c4 * scale[s + 4 * blocks];
            a5 += c5 * scale[s + 5 * blocks];
            a6 += c6 * scale[s + 6 * blocks];
            a7 += c7 * scale[s + 7 * blocks];
        }
        if (bias !== null) {
            a0 += bias[n]; a1 += bias[n + 1]; a2 += bias[n + 2]; a3 += bias[n + 3];
            a4 += bias[n + 4]; a5 += bias[n + 5]; a6 += bias[n + 6]; a7 += bias[n + 7];
        }
        const o = outOffset + n;
        out[o] = a0; out[o + 1] = a1; out[o + 2] = a2; out[o + 3] = a3;
        out[o + 4] = a4; out[o + 5] = a5; out[o + 6] = a6; out[o + 7] = a7;
    }
}

// The int8 weights' block size
const BLOCK = 32;


// Layer norm of rows (no bias), times (gamma + offset)
function layerNorm(out, outOffset, x, xOffset, rows, dim, gamma, offset) {
    for (let row = 0; row < rows; row++) {
        const xBase = xOffset + row * dim;
        const outBase = outOffset + row * dim;
        let mean = 0;
        for (let ix = 0; ix < dim; ix++) {
            mean += x[xBase + ix];
        }
        mean /= dim;
        let variance = 0;
        for (let ix = 0; ix < dim; ix++) {
            const delta = x[xBase + ix] - mean;
            variance += delta * delta;
        }
        const inverse = 1 / Math.sqrt(variance / dim + 1e-5);
        for (let ix = 0; ix < dim; ix++) {
            out[outBase + ix] = (x[xBase + ix] - mean) * inverse * (gamma[ix] + offset);
        }
    }
}


const silu = (value) => value / (1 + Math.exp(-value));


// GELU with erf (Abramowitz and Stegun 7.1.26, error < 1.5e-7)
function gelu(value) {
    const z = Math.abs(value) * Math.SQRT1_2;
    const t = 1 / (1 + 0.3275911 * z);
    const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
    return 0.5 * value * (1 + (value < 0 ? -erf : erf));
}


// One attention head: out[outOffset, ...headDim] = softmax(q . k[keys] / sqrt(headDim)) . v[keys]
function attendHead(out, outOffset, q, qOffset, k, kOffset, v, vOffset, stride, keyStart, keyEnd, headDim, scores) {
    const scale = 1 / Math.sqrt(headDim);
    let max = -Infinity;
    for (let key = keyStart; key < keyEnd; key++) {
        const kBase = kOffset + key * stride;
        let dot = 0;
        for (let ix = 0; ix < headDim; ix++) {
            dot += q[qOffset + ix] * k[kBase + ix];
        }
        dot *= scale;
        scores[key - keyStart] = dot;
        if (dot > max) {
            max = dot;
        }
    }
    let sum = 0;
    for (let key = keyStart; key < keyEnd; key++) {
        const weight = Math.exp(scores[key - keyStart] - max);
        scores[key - keyStart] = weight;
        sum += weight;
    }
    for (let ix = 0; ix < headDim; ix++) {
        out[outOffset + ix] = 0;
    }
    for (let key = keyStart; key < keyEnd; key++) {
        const weight = scores[key - keyStart] / sum;
        const vBase = vOffset + key * stride;
        for (let ix = 0; ix < headDim; ix++) {
            out[outOffset + ix] += weight * v[vBase + ix];
        }
    }
}


// One attention head over a list of key rows
function attendKeys(out, outOffset, q, qOffset, k, v, headOffset, stride, keys, headDim, scores) {
    const scale = 1 / Math.sqrt(headDim);
    let max = -Infinity;
    for (let ix = 0; ix < keys.length; ix++) {
        const kBase = keys[ix] * stride + headOffset;
        let dot = 0;
        for (let jx = 0; jx < headDim; jx++) {
            dot += q[qOffset + jx] * k[kBase + jx];
        }
        dot *= scale;
        scores[ix] = dot;
        if (dot > max) {
            max = dot;
        }
    }
    let sum = 0;
    for (let ix = 0; ix < keys.length; ix++) {
        scores[ix] = Math.exp(scores[ix] - max);
        sum += scores[ix];
    }
    for (let jx = 0; jx < headDim; jx++) {
        out[outOffset + jx] = 0;
    }
    for (let ix = 0; ix < keys.length; ix++) {
        const weight = scores[ix] / sum;
        const vBase = keys[ix] * stride + headOffset;
        for (let jx = 0; jx < headDim; jx++) {
            out[outOffset + jx] += weight * v[vBase + jx];
        }
    }
}


// A growable buffer of rows
class Rows {
    constructor(dim, pad = 0) {
        this.dim = dim;
        this.data = new Float32Array(Math.max(64, 2 * pad) * dim);
        this.count = pad;
    }

    reserve(rows) {
        const size = (this.count + rows) * this.dim;
        if (size > this.data.length) {
            const data = new Float32Array(Math.max(size, 2 * this.data.length));
            data.set(this.data.subarray(0, this.count * this.dim));
            this.data = data;
        }
    }
}


// The Moonshine model
export class Moonshine {
    // tensors - from parseSafetensors (int8 matrices have "<name>.scale" row scales)
    // vocab - {config, pieces, special}
    constructor(tensors, vocab) {
        const {config} = vocab;
        this.config = config;
        this.dim = config.hidden_size;
        this.heads = config.num_attention_heads;
        this.headDim = config.head_dim;
        this.frameLength = Math.round(config.encoder_config.sample_rate * config.encoder_config.frame_ms / 1000);
        this.vocabSize = config.vocab_size;
        this.maxFrames = config.max_position_embeddings;
        this.logits = null;

        // int8 weights stay int8 (with a float32 scale per block of 32), and the rest are float32
        const float = (name) => {
            const tensor = tensors[name];
            const scale = tensors[`${name}.scale`]?.data;
            if (scale === undefined) {
                return tensor.data instanceof Float32Array ? tensor.data.slice() : Float32Array.from(tensor.data);
            }
            const out = new Float32Array(tensor.data.length);
            const block = tensor.data.length / scale.length;
            for (let ix = 0; ix < out.length; ix++) {
                out[ix] = tensor.data[ix] * scale[Math.floor(ix / block)];
            }
            return out;
        };
        const concat = (Type, parts) => {
            const data = new Type(parts.reduce((total, part) => total + part.length, 0));
            let offset = 0;
            for (const part of parts) {
                data.set(part, offset);
                offset += part.length;
            }
            return data;
        };
        const linear = (...names) => {
            const inDim = tensors[names[0]].shape.slice(1).reduce((product, size) => product * size, 1);
            if (tensors[`${names[0]}.scale`] !== undefined) {
                const data = concat(Int8Array, names.map((name) => tensors[name].data));
                const scale = concat(Float32Array, names.map((name) => tensors[`${name}.scale`].data));
                return {data, scale, inDim, 'outDim': data.length / inDim};
            }
            const data = concat(Float32Array, names.map(float));
            return {data, 'scale': null, inDim, 'outDim': data.length / inDim};
        };

        // The encoder - the convolution weights are reordered from [out, in, kernel] to [out, kernel, in] so a
        // convolution is a matrix multiply over overlapping rows
        const enc = 'model.encoder.';
        const conv = (name) => {
            const data = float(name);
            const [outDim, inDim, kernel] = tensors[name].shape;
            const out = new Float32Array(data.length);
            for (let outIx = 0; outIx < outDim; outIx++) {
                for (let inIx = 0; inIx < inDim; inIx++) {
                    for (let kIx = 0; kIx < kernel; kIx++) {
                        out[(outIx * kernel + kIx) * inDim + inIx] = data[(outIx * inDim + inIx) * kernel + kIx];
                    }
                }
            }
            return {'data': out, 'scale': null, 'inDim': kernel * inDim, outDim, kernel};
        };
        this.compK = Math.exp(float(`${enc}embedder.comp.log_k`)[0]);
        this.embedLinear = linear(`${enc}embedder.linear.weight`);
        this.conv1 = conv(`${enc}embedder.conv1.weight`);
        this.conv1Bias = float(`${enc}embedder.conv1.bias`);
        this.conv2 = conv(`${enc}embedder.conv2.weight`);
        this.conv2Bias = float(`${enc}embedder.conv2.bias`);
        this.encoderLayers = config.encoder_config.sliding_windows.map(([left, right], ix) => {
            const pre = `${enc}layers.${ix}.`;
            return {
                left,
                right,
                'lookahead': Math.max(right - 1, 0),
                'norm1': float(`${pre}input_layernorm.gamma`),
                'qkv': linear(`${pre}self_attn.q_proj.weight`, `${pre}self_attn.k_proj.weight`, `${pre}self_attn.v_proj.weight`),
                'o': linear(`${pre}self_attn.o_proj.weight`),
                'norm2': float(`${pre}post_attention_layernorm.gamma`),
                'fc1': linear(`${pre}mlp.fc1.weight`),
                'fc1Bias': float(`${pre}mlp.fc1.bias`),
                'fc2': linear(`${pre}mlp.fc2.weight`),
                'fc2Bias': float(`${pre}mlp.fc2.bias`)
            };
        });
        this.encoderNorm = float(`${enc}final_norm.gamma`);

        // The decoder
        const dec = 'model.decoder.';
        const embed = tensors[`${dec}embed_tokens.weight`];
        this.embedTokens = embed.data.slice();
        this.embedScale = tensors[`${dec}embed_tokens.weight.scale`]?.data.slice() ?? null;
        this.embedBlock = this.embedScale === null ? 1 : this.embedTokens.length / this.embedScale.length;
        this.posEmb = float(`${dec}pos_emb.weight`);
        this.decoderLayers = Array.from({'length': config.num_hidden_layers}, (_, ix) => {
            const pre = `${dec}layers.${ix}.`;
            return {
                'norm1': float(`${pre}input_layernorm.weight`),
                'qkv': linear(`${pre}self_attn.q_proj.weight`, `${pre}self_attn.k_proj.weight`, `${pre}self_attn.v_proj.weight`),
                'o': linear(`${pre}self_attn.o_proj.weight`),
                'norm2': float(`${pre}post_attention_layernorm.weight`),
                'crossQ': linear(`${pre}encoder_attn.q_proj.weight`),
                'crossKV': linear(`${pre}encoder_attn.k_proj.weight`, `${pre}encoder_attn.v_proj.weight`),
                'crossO': linear(`${pre}encoder_attn.o_proj.weight`),
                'norm3': float(`${pre}final_layernorm.weight`),
                'fc1': linear(`${pre}mlp.fc1.weight`),
                'fc1Bias': float(`${pre}mlp.fc1.bias`),
                'fc2': linear(`${pre}mlp.fc2.weight`),
                'fc2Bias': float(`${pre}mlp.fc2.bias`)
            };
        });
        this.decoderNorm = float(`${dec}norm.weight`);
        this.projOut = linear('proj_out.weight');

        // Rotary embedding frequencies (partial rotation of interleaved pairs)
        const rotaryDim = Math.floor(this.headDim * (config.rope_parameters.partial_rotary_factor ?? 1));
        this.rotaryPairs = rotaryDim / 2;
        this.invFreq = Array.from({'length': this.rotaryPairs}, (_, ix) => 1 / (config.rope_parameters.rope_theta ** (2 * ix / rotaryDim)));

        // The tokenizer's pieces
        this.pieces = vocab.pieces;
        this.special = new Set(vocab.special);
        this.startToken = config.decoder_start_token_id;
        this.endToken = config.eos_token_id;
    }


    // x rows (with a stride) times a linear layer's weights
    linear(out, outOffset, x, xOffset, rows, layer, bias = null, xStride = layer.inDim) {
        if (layer.scale === null) {
            matmul(out, outOffset, x, xOffset, xStride, rows, layer.data, layer.inDim, layer.outDim, bias);
        } else {
            matmulInt8(out, outOffset, x, xOffset, xStride, rows, layer.data, layer.scale, layer.inDim, layer.outDim, bias);
        }
    }


    // Start a transcription
    transcription() {
        return new Transcription(this);
    }


    // A decoder cache - the self-attention keys and values of decoded tokens, which form a tree (each token's parent is
    // the cache index of the token before it, or -1)
    decoderCache() {
        return new DecoderCache(this);
    }


    // Run the decoder on tokens - rows are {token, parent} (parent is a cache index or -1). Each row attends to its
    // ancestors and itself. The rows are added to the cache. Returns the final-norm rows.
    decoderForward(transcription, cache, rows) {
        const {dim, heads, headDim} = this;
        const count = rows.length;
        const first = cache.count;

        // Each row's position and attention keys (its ancestors, then itself)
        const keys = rows.map((row, ix) => {
            const chain = [first + ix];
            for (let parent = row.parent; parent >= 0; parent = cache.parents[parent]) {
                chain.push(parent);
            }
            return chain.reverse();
        });
        for (const row of rows) {
            cache.parents.push(row.parent);
        }
        cache.count += count;

        const x = new Float32Array(count * dim);
        for (let row = 0; row < count; row++) {
            const {token} = rows[row];
            for (let ix = 0; ix < dim; ix++) {
                const index = token * dim + ix;
                x[row * dim + ix] = this.embedTokens[index] * (this.embedScale === null ? 1 : this.embedScale[Math.floor(index / this.embedBlock)]);
            }
        }
        const cos = new Float64Array(count * this.rotaryPairs);
        const sin = new Float64Array(count * this.rotaryPairs);
        for (let row = 0; row < count; row++) {
            const position = keys[row].length - 1;
            for (let pair = 0; pair < this.rotaryPairs; pair++) {
                cos[row * this.rotaryPairs + pair] = Math.cos(position * this.invFreq[pair]);
                sin[row * this.rotaryPairs + pair] = Math.sin(position * this.invFreq[pair]);
            }
        }
        const h = new Float32Array(count * dim);
        const qkv = new Float32Array(count * 3 * dim);
        const q = new Float32Array(count * dim);
        const attn = new Float32Array(count * dim);
        const proj = new Float32Array(count * dim);
        const mlpDim = this.decoderLayers[0].fc2.inDim;
        const mlp = new Float32Array(count * 2 * mlpDim);
        const gated = new Float32Array(count * mlpDim);
        const {frames} = transcription;
        const scores = new Float64Array(Math.max(frames, ...keys.map((chain) => chain.length)));
        for (let layerIx = 0; layerIx < this.decoderLayers.length; layerIx++) {
            const layer = this.decoderLayers[layerIx];

            // Self-attention with the cache
            layerNorm(h, 0, x, 0, count, dim, layer.norm1, 0);
            this.linear(qkv, 0, h, 0, count, layer.qkv);
            for (let row = 0; row < count; row++) {
                for (let head = 0; head < heads; head++) {
                    const base = row * 3 * dim + head * headDim;
                    for (let pair = 0; pair < this.rotaryPairs; pair++) {
                        const c = cos[row * this.rotaryPairs + pair];
                        const s = sin[row * this.rotaryPairs + pair];
                        const qx = base + 2 * pair;
                        const q0 = qkv[qx], q1 = qkv[qx + 1];
                        qkv[qx] = q0 * c - q1 * s;
                        qkv[qx + 1] = q1 * c + q0 * s;
                        const kx = qx + dim;
                        const k0 = qkv[kx], k1 = qkv[kx + 1];
                        qkv[kx] = k0 * c - k1 * s;
                        qkv[kx + 1] = k1 * c + k0 * s;
                    }
                }
            }
            const cacheK = cache.keys[layerIx];
            const cacheV = cache.values[layerIx];
            cacheK.reserve(count);
            cacheV.reserve(count);
            for (let row = 0; row < count; row++) {
                cacheK.data.set(qkv.subarray(row * 3 * dim + dim, row * 3 * dim + 2 * dim), (first + row) * dim);
                cacheV.data.set(qkv.subarray(row * 3 * dim + 2 * dim, row * 3 * dim + 3 * dim), (first + row) * dim);
            }
            cacheK.count += count;
            cacheV.count += count;
            for (let row = 0; row < count; row++) {
                for (let head = 0; head < heads; head++) {
                    const headOffset = head * headDim;
                    attendKeys(attn, row * dim + headOffset, qkv, row * 3 * dim + headOffset, cacheK.data, cacheV.data, headOffset, dim, keys[row], headDim, scores);
                }
            }
            this.linear(proj, 0, attn, 0, count, layer.o);
            for (let ix = 0; ix < x.length; ix++) {
                x[ix] += proj[ix];
            }

            // Cross-attention to the encoded audio
            layerNorm(h, 0, x, 0, count, dim, layer.norm2, 0);
            this.linear(q, 0, h, 0, count, layer.crossQ);
            const kv = transcription.cross[layerIx].data;
            for (let row = 0; row < count; row++) {
                for (let head = 0; head < heads; head++) {
                    const headOffset = head * headDim;
                    attendHead(attn, row * dim + headOffset, q, row * dim + headOffset, kv, headOffset, kv, dim + headOffset, 2 * dim, 0, frames, headDim, scores);
                }
            }
            this.linear(proj, 0, attn, 0, count, layer.crossO);
            for (let ix = 0; ix < x.length; ix++) {
                x[ix] += proj[ix];
            }

            // Gated MLP
            layerNorm(h, 0, x, 0, count, dim, layer.norm3, 0);
            this.linear(mlp, 0, h, 0, count, layer.fc1, layer.fc1Bias);
            for (let row = 0; row < count; row++) {
                for (let ix = 0; ix < mlpDim; ix++) {
                    gated[row * mlpDim + ix] = mlp[row * 2 * mlpDim + ix] * silu(mlp[row * 2 * mlpDim + mlpDim + ix]);
                }
            }
            this.linear(proj, 0, gated, 0, count, layer.fc2, layer.fc2Bias);
            for (let ix = 0; ix < x.length; ix++) {
                x[ix] += proj[ix];
            }
        }
        layerNorm(h, 0, x, 0, count, dim, this.decoderNorm, 0);
        return h;
    }


    // Next-token log probabilities of decoder rows (rows x vocabulary) - in a buffer reused by the next call
    logProbabilities(h, rows) {
        if ((this.logits?.length ?? 0) < rows * this.vocabSize) {
            this.logits = new Float32Array(rows * this.vocabSize);
        }
        const logits = this.logits.subarray(0, rows * this.vocabSize);
        this.linear(logits, 0, h, 0, rows, this.projOut);
        for (let row = 0; row < rows; row++) {
            const base = row * this.vocabSize;
            let max = -Infinity;
            for (let ix = 0; ix < this.vocabSize; ix++) {
                max = Math.max(max, logits[base + ix]);
            }
            let sum = 0;
            for (let ix = 0; ix < this.vocabSize; ix++) {
                sum += Math.exp(logits[base + ix] - max);
            }
            const logSumExp = max + Math.log(sum);
            for (let ix = 0; ix < this.vocabSize; ix++) {
                logits[base + ix] -= logSumExp;
            }
        }
        return logits;
    }


    // Greedy decode of the encoded audio - returns {tokens, logprob}
    decode(transcription, maxTokens) {
        const cache = this.decoderCache();
        const tokens = [this.startToken];
        let logprob = 0;
        while (tokens.length < maxTokens) {
            const h = this.decoderForward(transcription, cache, [{'token': tokens[tokens.length - 1], 'parent': cache.count - 1}]);
            const logprobs = this.logProbabilities(h, 1);
            let best = 0;
            for (let ix = 1; ix < this.vocabSize; ix++) {
                if (logprobs[ix] > logprobs[best]) {
                    best = ix;
                }
            }
            logprob += logprobs[best];
            tokens.push(best);
            if (best === this.endToken) {
                break;
            }
        }
        return {tokens, logprob};
    }


    // Token IDs to text
    detokenize(tokens) {
        const bytes = [];
        for (const token of tokens) {
            if (!this.special.has(token)) {
                const piece = this.pieces[token];
                const byte = piece.match(/^<0x([0-9A-Fa-f]{2})>$/);
                if (byte !== null) {
                    bytes.push(parseInt(byte[1], 16));
                } else {
                    bytes.push(...new TextEncoder().encode(piece.replaceAll('\u2581', ' ')));
                }
            }
        }
        const text = new TextDecoder().decode(new Uint8Array(bytes));
        return text.startsWith(' ') ? text.slice(1) : text;
    }
}


// A decoder cache: self-attention keys and values by layer, and each row's parent row
class DecoderCache {
    constructor(model) {
        this.count = 0;
        this.parents = [];
        this.keys = model.decoderLayers.map(() => new Rows(model.dim));
        this.values = model.decoderLayers.map(() => new Rows(model.dim));
    }
}


// A streaming transcription - push 16 kHz audio as it arrives, then finish
class Transcription {
    constructor(model) {
        this.model = model;
        const {dim} = model;
        this.pending = new Float32Array(0);
        this.samples = 0;
        this.embedded = new Rows(dim, model.conv1.kernel - 1);
        this.convolved = new Rows(model.conv1.outDim, model.conv2.kernel - 1);
        this.layers = Array.from({'length': model.encoderLayers.length + 1}, () => new Rows(dim));
        this.qkv = model.encoderLayers.map(() => new Rows(3 * dim));
        this.cross = model.decoderLayers.map(() => new Rows(2 * dim));
        this.frames = 0;
        this.finished = false;
    }


    // Encode more audio (any length)
    push(audio) {
        const {model} = this;
        const {dim, frameLength} = model;
        const pending = new Float32Array(this.pending.length + audio.length);
        pending.set(this.pending);
        pending.set(audio, this.pending.length);
        const frames = Math.min(Math.floor(pending.length / frameLength), 4 * model.maxFrames - this.samples / frameLength);
        this.pending = pending.slice(frames * frameLength);
        this.samples += frames * frameLength;

        // Frame normalization, asinh compression, linear, SiLU
        if (frames > 0) {
            const normalized = new Float32Array(frames * frameLength);
            for (let frame = 0; frame < frames; frame++) {
                const base = frame * frameLength;
                let mean = 0;
                for (let ix = 0; ix < frameLength; ix++) {
                    mean += pending[base + ix];
                }
                mean /= frameLength;
                let power = 0;
                for (let ix = 0; ix < frameLength; ix++) {
                    const delta = pending[base + ix] - mean;
                    power += delta * delta;
                }
                const inverse = 1 / Math.sqrt(power / frameLength + 1e-6);
                for (let ix = 0; ix < frameLength; ix++) {
                    normalized[base + ix] = Math.asinh(model.compK * (pending[base + ix] - mean) * inverse);
                }
            }
            const {embedded} = this;
            embedded.reserve(frames);
            model.linear(embedded.data, embedded.count * dim, normalized, 0, frames, model.embedLinear);
            for (let ix = embedded.count * dim; ix < (embedded.count + frames) * dim; ix++) {
                embedded.data[ix] = silu(embedded.data[ix]);
            }
            embedded.count += frames;
        }
        this.advance(false);
    }


    // Encode the rest (the frames that were waiting for lookahead)
    finish() {
        this.finished = true;
        this.advance(true);
    }


    // Advance each stage as far as its inputs allow
    advance(final) {
        const {model} = this;
        const {dim, heads, headDim} = model;

        // The causal convolutions (kernel 5, stride 2): output t needs padded input rows 2t through 2t + 4
        const convolve = (input, output, layer, bias, activation) => {
            const pad = layer.kernel - 1;
            const inputRows = input.count - pad;
            const outputCount = output === this.convolved ? output.count - (model.conv2.kernel - 1) : output.count;
            const ready = inputRows > 0 ? Math.floor((inputRows - 1) / 2) + 1 : 0;
            const rows = ready - outputCount;
            if (rows > 0) {
                output.reserve(rows);
                const outOffset = output.count * output.dim;
                model.linear(output.data, outOffset, input.data, 2 * outputCount * input.dim, rows, layer, bias, 2 * input.dim);
                if (activation) {
                    for (let ix = outOffset; ix < outOffset + rows * output.dim; ix++) {
                        output.data[ix] = silu(output.data[ix]);
                    }
                }
                output.count += rows;
            }
        };
        convolve(this.embedded, this.convolved, model.conv1, model.conv1Bias, true);
        convolve(this.convolved, this.layers[0], model.conv2, model.conv2Bias, false);

        // The transformer layers - a frame's output waits for its lookahead frames (unless final)
        for (let layerIx = 0; layerIx < model.encoderLayers.length; layerIx++) {
            const layer = model.encoderLayers[layerIx];
            const input = this.layers[layerIx];
            const output = this.layers[layerIx + 1];
            const qkv = this.qkv[layerIx];
            const count = input.count;

            // Query, key, and value of the new input frames
            const newRows = count - qkv.count;
            if (newRows > 0) {
                const h = new Float32Array(newRows * dim);
                layerNorm(h, 0, input.data, qkv.count * dim, newRows, dim, layer.norm1, 1);
                qkv.reserve(newRows);
                model.linear(qkv.data, qkv.count * 3 * dim, h, 0, newRows, layer.qkv);
                qkv.count = count;
            }

            // Output frames
            const start = output.count;
            const end = final ? count : Math.max(count - layer.lookahead, start);
            const rows = end - start;
            if (rows > 0) {
                const attn = new Float32Array(rows * dim);
                const scores = new Float64Array(layer.left + layer.right);
                for (let row = 0; row < rows; row++) {
                    const frame = start + row;
                    const keyStart = Math.max(0, frame - layer.left + 1);
                    const keyEnd = Math.min(count, frame + Math.max(layer.right, 1));
                    for (let head = 0; head < heads; head++) {
                        const headOffset = head * headDim;
                        attendHead(
                            attn, row * dim + headOffset, qkv.data, frame * 3 * dim + headOffset,
                            qkv.data, dim + headOffset, qkv.data, 2 * dim + headOffset, 3 * dim, keyStart, keyEnd, headDim, scores
                        );
                    }
                }
                output.reserve(rows);
                const residual = output.data.subarray(start * dim, end * dim);
                model.linear(residual, 0, attn, 0, rows, layer.o);
                for (let ix = 0; ix < rows * dim; ix++) {
                    residual[ix] += input.data[start * dim + ix];
                }
                const h = new Float32Array(rows * dim);
                layerNorm(h, 0, residual, 0, rows, dim, layer.norm2, 1);
                const mlp = new Float32Array(rows * layer.fc1.outDim);
                model.linear(mlp, 0, h, 0, rows, layer.fc1, layer.fc1Bias);
                for (let ix = 0; ix < mlp.length; ix++) {
                    mlp[ix] = gelu(mlp[ix]);
                }
                model.linear(h, 0, mlp, 0, rows, layer.fc2, layer.fc2Bias);
                for (let ix = 0; ix < rows * dim; ix++) {
                    residual[ix] += h[ix];
                }
                output.count = end;
            }
        }

        // Final norm, position embeddings, and the decoder's cross-attention keys and values of the new frames
        const last = this.layers[this.layers.length - 1];
        const rows = last.count - this.frames;
        if (rows > 0) {
            const memory = new Float32Array(rows * dim);
            layerNorm(memory, 0, last.data, this.frames * dim, rows, dim, model.encoderNorm, 1);
            for (let ix = 0; ix < rows * dim; ix++) {
                memory[ix] += model.posEmb[this.frames * dim + ix];
            }
            for (let layerIx = 0; layerIx < model.decoderLayers.length; layerIx++) {
                const cross = this.cross[layerIx];
                cross.reserve(rows);
                model.linear(cross.data, cross.count * 2 * dim, memory, 0, rows, model.decoderLayers[layerIx].crossKV);
                cross.count += rows;
            }
            this.frames += rows;
        }
    }


    // The encoder output rows (for checks against the reference)
    encoded() {
        const {dim} = this.model;
        const last = this.layers[this.layers.length - 1];
        const out = new Float32Array(this.frames * dim);
        layerNorm(out, 0, last.data, 0, this.frames, dim, this.model.encoderNorm, 1);
        return out;
    }
}
