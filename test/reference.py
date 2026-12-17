# Reference transcriptions with PyTorch and Transformers, for test/checkModel.mjs: writes the LibriSpeech sample's
# WAV files, each utterance's tokens and text, and the first utterance's encoder output.
# Requires torch, transformers, numpy, soundfile, and pyarrow.
#
# usage: python3 test/reference.py <model download directory> <librispeech parquet> <out directory>
import io
import json
import sys
import time

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf
import torch
from transformers import AutoProcessor, MoonshineStreamingForConditionalGeneration

model_dir, parquet, out = sys.argv[1:4]
torch.set_num_threads(1)
processor = AutoProcessor.from_pretrained(model_dir)
model = MoonshineStreamingForConditionalGeneration.from_pretrained(model_dir).eval()

cases = []
total_audio = total_time = 0
for ix, row in enumerate(pq.read_table(parquet).to_pylist()):
    audio, rate = sf.read(io.BytesIO(row['audio']['bytes']), dtype='float32')
    assert rate == 16000
    name = f'libri{ix:02d}'
    sf.write(f'{out}/{name}.wav', audio, 16000, subtype='PCM_16')
    audio = sf.read(f'{out}/{name}.wav', dtype='float32')[0]  # the 16-bit audio the JavaScript reads
    inputs = processor(audio, return_tensors='pt', sampling_rate=16000)
    max_length = int(inputs.attention_mask.sum().item() * 6.5 / 16000)
    start = time.perf_counter()
    with torch.no_grad():
        ids = model.generate(**inputs, max_length=max_length)
    total_time += time.perf_counter() - start
    total_audio += len(audio) / 16000
    cases.append({'name': name, 'text': row['text'], 'ids': ids[0].tolist(), 'hyp': processor.decode(ids[0], skip_special_tokens=True)})
    if ix == 0:
        with torch.no_grad():
            encoded = model.model.encoder(inputs.input_values, attention_mask=inputs.attention_mask).last_hidden_state
        np.asarray(encoded[0], dtype=np.float32).tofile(f'{out}/encoder.f32')
with open(f'{out}/reference.json', 'w') as file:
    json.dump(cases, file, indent=1)
print(f'{len(cases)} utterances; PyTorch on one CPU thread: real-time factor {total_time / total_audio:.3f}')
