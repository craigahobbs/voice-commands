# Voice commands for static web sites - stage 1 demo

A static web page you can talk to. It listens to the microphone for a site's fixed set of commands. For each
utterance it produces a table of the active command IDs with their probabilities, plus "none". The page acts when
the top command's probability is at least a threshold. Speech recognition runs in the page, in a worker, in plain
JavaScript (no WebAssembly, no WebGPU, no dependencies). No audio leaves the computer.

The demo site is "Demo Bank", a fictional bank with no real accounts. Say "show me my account balance" and it goes to
the sign-in page; say "sign in" and it continues to the balance.


## Run it

```sh
make run
```

Open http://localhost:8000 and click "Turn on voice". The microphone needs `localhost` or HTTPS.

The first run downloads Moonshine streaming tiny from Hugging Face (176 MB, a pinned revision checked by SHA-256). It
then builds the int8 model files in `model/` (49 MB, 45 MB gzipped) and compiles `commands.json` to
`lib/commands.js`. You need Node.js 22 or later and Python 3 (for `http.server`).

To publish the site, run `make model commands`, then upload the directory to any static host. The generated files
are not in git.


## How it works

- **Speech model.** [Moonshine streaming tiny](https://huggingface.co/moonshine-ai/moonshine-streaming-tiny) (MIT
  License): 44M parameters, English. `lib/moonshine.js` is a plain JavaScript port that matches PyTorch's tokens
  exactly in float32. The weights are int8 with a scale per 32 weights; the audio front end stays float16. Its word
  error rate equals float32's on the LibriSpeech sample (10.5%).
- **Streaming.** The encoder runs while you speak (sliding-window attention, causal convolutions). When speech ends,
  only the last 240 ms of encoder lookahead and the command scoring remain.
- **Command tree.** `commands.json` defines the commands and their phrases. Each phrase uses `[optional]` words and
  `(a | b)` alternatives, and a command can have child commands. `build/compileCommands.mjs` expands and tokenizes
  the phrases into a token tree, `lib/commands.js`.
- **Choosing** (`lib/chooser.js`). The decoder walks the token tree. At each node, the model's next-token
  probabilities split the node's probability among the phrases that continue, the end of a phrase, and everything
  else ("none"). Branches below 0.2% are pruned. The cost depends on how many phrases are plausible, not how many
  exist.
  - **Spelling variants:** capitalization, title case, and commas are allowed.
  - **Command prior:** a factor ("boost", default 100) for how much more likely a command is than the model's
    general prior assumes.
- **Context.** Commands under a page's command are active only on that page. Only the active commands are scored.


## Define commands

```json
{
    "prefixes": ["please", "(can | could) you [please]", "now"],
    "suffixes": ["please", "now", "for me"],
    "commands": [
        {"id": "balance", "phrases": ["show [me] my [account] balance", "(what's | what is) my [account] balance"]},
        {"id": "transactions", "phrases": ["show [me] my [recent] transactions"], "commands": [
            {"id": "deposits", "phrases": ["show [me] [only] [the] deposits"]}
        ]}
    ]
}
```

```sh
make commands
```


## Use it in a page

```js
import {VoiceCommands} from './lib/voice.js';

const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'minChoice': 0.6});
voice.addEventListener('choices', ({detail}) => console.log(detail.choices, detail.none));  // every utterance
voice.addEventListener('choice', ({detail}) => navigate(detail.id));  // the top choice, if >= minChoice
voice.setContext('transactions');  // the current page's command ID
button.onclick = () => voice.start();  // from a click, for microphone permission
```


## Results

Measured on an Apple M3 Max, on one core.

**Spoken test cases.** 336 utterances: 42 sentences, each spoken by 8 macOS voices with different accents, using
boost 100 (`test/evalChooser.mjs`).

| Threshold | In-grammar commands acted on correctly | Wrong command | Off-topic false triggers |
| --- | --- | --- | --- |
| 50% | 98% | 0% | 0 of 120 |
| 60% (default) | 96% | 0% | 0 of 120 |
| 80% | 95% | 0% | 0 of 120 |

- **Top choice:** it was the right command for all 168 in-grammar utterances. A miss is always "no action", never a
  wrong command. The misses are badly misheard words ("Cabs all that's rads for" for "Cancel the transfer").
- **Off-topic speech:** 120 utterances, including "help yourself to some cookies" and "I have to go home early
  today". The closest came within about 16x of triggering at the default threshold.
- **Unlisted paraphrases** ("take me to my balance") never act. Every phrasing must be in the command tree.

**Speed.**

- **End of speech to choices:** median 73 ms, 90th percentile 147 ms, max 235 ms. The voice detector first waits
  0.5 s of silence to decide speech has ended.
- **Streaming encoder:** 167 ms per second of audio, 17% of a core while speaking.
- **Model:** loads and expands in about 0.1 s from a local file. Memory is about 150-200 MB, with the weights as
  float32 for speed.

**Headless Chrome** (`test/browserTest.mjs`). A WAV file stands in for the microphone, through the full path:
AudioWorklet, resampling, voice detection, worker, choice, navigation. An 8-utterance session was all correct, with
choices 87-195 ms after speech ended.

- **Session:** balance (redirected to sign-in), sign in, transactions, deposits, weather (none), transfer, never
  mind, log out.
- **Not tested:** Safari, which has the same features and a faster JavaScript engine for these kernels, and Firefox.


## Limits

- **English only**, like the model.
- **Phrasings:** only listed phrasings act. Generating paraphrases at build time is the next step.
- **Test voices:** they are synthetic. Real microphones, rooms, and accents need testing.
- **Noise:** the voice detector is energy-based, so steady noise or a TV can start an utterance. The command scoring
  rejects off-topic speech, but use confirmation for consequential actions.


## Development

- **`make eval`** - scores the spoken test cases in `test/cases.json`. It speaks them with 8 macOS voices first.
- **`make browser-test`** - runs a scripted session in headless Chrome, with a WAV file as the microphone (macOS).
- **`make reference-check`** - checks the JavaScript model against PyTorch on the LibriSpeech sample: identical
  tokens in float32, a streaming encoder identical to the whole-utterance encoder, and int8's word error rate. It
  also checks the JavaScript tokenizer against Hugging Face's. It needs a Python with torch, transformers, numpy,
  soundfile, pyarrow, and tokenizers (`PYTHON=...`).
- **`node test/debugPath.mjs`** - shows where a phrase's probability goes, token by token.
- **`make clean`** - removes the downloads and everything built.


## Files

- `index.html`, `app.js`, `style.css` - the demo site
- `commands.json` - the demo site's command tree
- `lib/voice.js` - the page API (`VoiceCommands`)
- `lib/worker.js` - the worker: audio, voice detection, encoder, choices
- `lib/capture.js` - the microphone audio worklet
- `lib/moonshine.js` - the speech model
- `lib/chooser.js` - command scoring
- `lib/audio.js` - resampler and voice detector (the detector is from omni-talk)
- `build/buildModel.mjs` - downloads the model and builds the int8 model files
- `build/compileCommands.mjs` - the command compiler and tokenizer
- `test/` - the evaluation, the browser test, and the reference checks


## License

MIT - see `LICENSE`. The model weights are
[Moonshine streaming tiny](https://huggingface.co/moonshine-ai/moonshine-streaming-tiny) by Moonshine AI (Useful
Sensors), MIT License. They are downloaded at build time.
