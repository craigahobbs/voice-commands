# Voice commands for static web sites

A static web page you can talk to. It listens to the microphone for a site's fixed set of commands. For each
utterance it produces a table of the active command IDs with their probabilities, plus "none". The page acts when
the top command's probability is at least a threshold. Commands can take numbers ("transfer 50 dollars"). Speech
recognition runs in the page, in a worker, in plain JavaScript (no WebAssembly, no WebGPU). No audio leaves the
computer.

The demo site is "Demo Bank", a fictional bank with no real accounts. Say "show me my account balance" and it says
"Please sign in first"; say "sign in" and it continues. Say "transfer 500 dollars to Mom", or "what's the weather" -
the weather is real, from [Open-Meteo](https://open-meteo.com/) (it asks for your location). It says what it does in a female voice, with
[PicoVox](https://github.com/craigahobbs/picovox) (speech synthesis in the page, also plain JavaScript).


## Run it

```sh
make run
```

Open http://localhost:8000 and click "Turn on voice". The microphone needs `localhost` or HTTPS. `make run` serves to
the network too (`BIND=127.0.0.1` for this computer only), so another device can load the page at the computer's
address - but not listen. For that, use HTTPS:

```sh
make run-https
```

It makes a self-signed certificate for the computer's network address (`build/https/`), and serves at
https://192.168.1.66:8443/ (your address - `HOST=...`, `HTTPS_PORT=...`). Each device warns about the certificate
once: in Chrome, "Advanced" and "Proceed"; in Safari, "Show Details" and "visit this website".

The first run downloads Moonshine streaming tiny from Hugging Face (176 MB, a pinned revision checked by SHA-256). It
then builds the int8 model files in `model/` (49 MB, 45 MB gzipped), compiles `commands.json` to `lib/commands.js`,
and installs PicoVox (`npm install`). You need Node.js 22 or later and Python 3 (for `http.server`).

To publish the site, run `make model commands node_modules`, then upload the directory to any static host. The
generated files are not in git.


## How it works

- **Speech model.** [Moonshine streaming tiny](https://huggingface.co/moonshine-ai/moonshine-streaming-tiny) (MIT
  License): 44M parameters, English. `lib/moonshine.js` is a plain JavaScript port that matches PyTorch's tokens
  exactly in float32. The weights are int8 with a scale per 32 weights; the audio front end stays float16. Its word
  error rate equals float32's on the LibriSpeech sample (10.5%).
- **Streaming.** The encoder runs while you speak (sliding-window attention, causal convolutions). When speech ends,
  only the last 240 ms of encoder lookahead and the command scoring remain.
- **Commands.** `build/compileCommands.mjs` expands each command's phrase patterns and tokenizes them into a token
  graph - a tree of the phrases whose identical endings are merged, so thousands of phrases take a few thousand
  nodes, with each node's children on different tokens - and into a regular expression per command
  (`lib/commands.js`).
- **Choosing** (`lib/chooser.js`). The decoder walks the token graph, scoring every phrase against the audio at once.
  At each node, the model's next-token probabilities split the node's probability among the phrases that continue,
  the end of a phrase, and everything else ("none"). Branches below 0.2% are pruned, so the cost depends on how many
  phrases are plausible, not how many exist.
  - **Spelling variants:** capitalization, title case, and commas are allowed.
  - **Command prior:** a factor ("boost", default 100) for how much more likely a command is than the model's
    general prior assumes.
  - **Slots:** a number slot (`{amount:1-10000}`) is a small graph of the numbers in its range, in digits and in
    words, as the model writes them; a list slot (`{payee}`) is a graph of the list's values. The choice has the most
    likely path's values - `{amount: 500, payee: "Mom"}`.
- **Text fallback.** When no command is likely enough, the page matches what the model heard (the transcript) to
  each command's regular expression - exact phrases, then patterns with gaps ("... balance").
- **Context.** Commands under a page's command are active only on that page. Only the active commands are scored.
- **Filler sounds.** A short utterance (under 1.5 s) waits for its transcript - about 65 ms - and doesn't act if it's
  only a filler sound ("Hmm.", "Huh.", "Um."): short commands like "thanks" score well on them.
- **Spoken replies.** The demo says what it does, in the response styles on now (see below). The voice commands
  ignore the microphone while it speaks, so it doesn't hear itself - keep replies short.


## Define commands

`commands.json` holds a site's **choice model** - written by the site's author: who visits, and each command's ID,
description, and a few examples - and its **match model**: every way people will say each command, as phrase
patterns.

```json
{
    "site": "Demo Bank - a fictional personal banking site...",
    "words": {"show": "show [me] | let me see | pull up | take me to"},
    "prefixes": ["please", "(can | could) you [please]", "I (want | need) to"],
    "suffixes": ["please", "for me"],
    "commands": [
        {"id": "balance", "description": "show the account balances", "examples": ["show my balance"],
            "phrases": ["[my] [account] balance", "<show> my [account] balance", "how much money do I have"]},
        {"id": "transfer", "description": "open the transfer form, optionally with an amount",
            "examples": ["transfer {amount:1-10000} dollars"], "commands": [
                {"id": "cancelTransfer", "description": "on the transfer page, cancel it", "examples": ["cancel the transfer"]}
        ]}
    ]
}
```

| Pattern | Meaning |
| --- | --- |
| `[words]` | optional |
| `(a \| b)` | a choice |
| `<name>` | a word group from `words` |
| `...` | a gap of up to 3 words - text fallback only |
| `{name:a-b}` | a number from a to b; `${name:a-b}` for "$50" |
| `{list}` | one of a list's values (`"lists": {"payee": {"Mom": "[my] (mom \| mum)"}}`) |
| `{list=V}` | a fixed value, without words: `save <amount> {payee=Savings}` has payee "Savings" |

**Questions.** A site's questions go in `questions`, each with its answers - commands that are active only while the
page asks that question (see Conversations below):

```json
"questions": [{"id": "yesNo", "description": "a yes-or-no question", "answers": [
    {"id": "yes", "description": "yes", "examples": ["yes"], "phrases": ["(yes | yeah | sure | okay) [please]", "go ahead"]},
    {"id": "no", "description": "no", "examples": ["no"], "phrases": ["(no | nope) [thanks | thank you]", "not now"]}
]}]
```

Answers don't get the site's prefixes and suffixes - they're replies, not requests ("yes please" is an answer's
phrase).

**Writing the match model.** The `voice-match-model` skill (`.claude/skills/voice-match-model/SKILL.md`) has an AI
write the match model from the choice model: model the users and their words, write test cases first, write the
patterns, then validate them with spoken audio and iterate. Compile with:

```sh
make commands
```


## Use it in a page

```js
import {VoiceCommands} from './lib/voice.js';

const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'minChoice': 0.6});
voice.addEventListener('choices', ({detail}) => console.log(detail.choices, detail.none));  // every utterance
voice.addEventListener('choice', ({detail}) => run(detail.id, detail.values));  // act - {amount: 50}
voice.setContext('transactions');  // the current page's command ID
voice.speaking(text, playback.finished);  // the page is saying text - you can talk over it
button.onclick = () => voice.start();  // from a click, for microphone permission
```

A `choice` comes from the audio (`source: "audio"`) or, with `textMatch` (the default), from the transcript
(`source: "text"`). `VoiceCommands.microphones()` and the `deviceId` property choose the microphone; if it disconnects,
listening stops with an `error` event.

## Conversations

A site can ask a question and listen for the answer - while it asks:

```js
const said = say('Transfer 50 dollars to Mom. Send it?');
const answer = await voice.ask('yesNo', {'after': said});  // {id: 'yes', ...}, or null
```

While the question is open, its answers are active along with the other commands - an answer resolves the promise
(as an `answer` event, not a `choice`); another command closes the question (null) and acts, so a person can ignore
the question; and the question closes 8 seconds after it's said, without an answer. `voice.answer('yes')` answers from a button.
Few answers active means accurate answers - in the dev cases, "yes" is 99% correct, "no" 100%, amounts 95% (with
the right value), and payees 92%.

The demo's conversations:

- **Help.** "Help" speaks an example for the page you're on - a different one each time - and offers the full list:
  "Try saying "show only deposits". Want the full list of voice commands?" "Show all voice commands" goes straight to
  the list.
- **Transfers.** A transfer asks for what wasn't said, then confirms: "transfer money" - "How much would you like to
  transfer?" - "fifty dollars" - "Who should I send it to?" - "my mom" - "Transfer 50 dollars to Mom. Send it?" -
  "yes". "Pay the rent" knows the payee (the landlord) and asks how much; "save 50 dollars" knows both. "No" leaves
  the form, where "transfer 60 dollars" changes it and asks again; "never mind" cancels it at any question. The
  answers are questions with slots - an amount (`howMuch`) and a payee (`toWhom`).
- **Help when it's going badly.** Frustration ("you're useless") gets "Sorry about that. Would you like some help?".
  After three near misses in two minutes she asks "Having trouble? Would you like some help?" - until you decline, for
  the visit. A near miss is an utterance that didn't act but seems meant as a command: its top choice was at least 5%
  likely, or it began like a command's phrase ("Show me my mortgage" - at least two words, and half of them, follow a
  phrase). On the dev cases, 8 of 9 requests the site can't do count, and 4 of 52 "none" remarks.

The caption shows the question with Yes and No buttons. A question closes when you leave the page some other way, so
a late "yes" can't send a transfer you walked away from.

## Talking over her (barge-in)

You can answer before she finishes ("Transfer 50 dollars to Mom. Send-" "Yes."), or give a new command: a command or
answer that acts stops her. The page tells the voice commands what it's saying (`voice.speaking(text, finished)`),
and the microphone stays on.

The microphone hears her too, unless you wear headphones - echo cancellation takes out most of her voice, but not
always all of it. So while she speaks:

- speech must be 10 dB louder to count, so a quiet echo of her doesn't start an utterance or keep one going;
- an utterance that overlaps her speech waits for its transcript, and her words are taken out of it - words in common
  with what she's saying, in runs of two or more, allowing for mishearing ("signed" heard as "sign");
- only an exact command or answer in the rest acts: "Transfer 50 dollars to Mom. Yes. Shall I send it?" is "yes", and
  her own "send it" is nothing.

`node test/echo.mjs` measures it: her voice (PicoVox), with a room's reflections, mixed at several levels under the
test voices' answers that start 60% of the way through her question, as she ends, or after her (8 voices, 14 answers
to 4 questions), through the page's listening pipeline and its rule for acting:

| Her echo | Answers at 60% (correct, and cut her off) | as she ends | after her | Her 87 responses alone |
| --- | --- | --- | --- | --- |
| none (headphones) | 97%, 56% | 96% | 97% | - |
| -30 dB | 96%, 56% | 96% | 96% | none acted |
| -20 dB | 88%, 27% | 97% | 97% | none acted |
| -10 dB | 73%, 0% | 94% | 97% | none acted |
| 0 dB (no echo cancellation) | 49%, 0% | 90% | 96% | none acted |

Her echo never acted. The 10 dB raise matters: without it, answers at 60% were 81% correct at -30 dB, and 7% cut
her off. The louder her echo, the less an answer over her is understood (two voices at once), and above
-20 dB, the utterance doesn't end until she does - the answer acts as she stops. Turn barge-in off with the demo's
"Let me talk over her" (Advanced) if she hears herself; `bargeIn: false` ignores the microphone while the page speaks.

## The demo's voice button

The demo shows one way to present it: a voice button in the header - a microphone orb that turns blue while
listening, with a ring that follows your voice and bars while it speaks - and captions under it with what it heard
and what it said, for a few seconds. The "Advanced" panel (collapsed at first) has the microphone, the threshold,
barge-in ("Let me talk over her"), and each utterance's choices.


## Spoken responses and styles

A site's model has three parts: the **choice model** (what can be said), the **match model** (how it's said), and the
**responses** (what the site says back). `responses.json` has the site's base responses, by key, and **styles** that
override some of them:

```json
{
    "speech": {"voice": "female"},
    "responses": {
        "going": "Going to {page}.",
        "signOut": "Signed out. Goodbye!"
    },
    "styles": [
        {"id": "short", "description": "Short replies", "speech": {"rate": 1.1}, "responses": {"going": "{page}."}},
        {"id": "holidays", "description": "Winter holidays", "from": "12-15", "to": "01-02", "responses": {
            "signOut": ["Signed out. Happy holidays!", "Signed out. Enjoy the holidays!"]
        }}
    ]
}
```

- **Two kinds of style.** A style the person chooses ("short replies" - in the demo, a setting, or say "be brief"),
  or a style on during dates: month-day for every year (a holiday), or year-month-day for once (a campaign).
- **Precedence.** The person's chosen styles come first, then the styles on today, then the base. Someone who asked
  for short replies doesn't get the long holiday greeting.
- **A list of texts** is said one at a time, at random, never the same one twice in a row.
- **Speech.** A style's `speech` options (PicoVox's `voice`, `style`, and `rate`) override the base's - the short
  style speaks a little faster.
- **Checked.** A style may override only the base's keys, using only the base response's `{values}`, and a response
  has at most 15 words (the page doesn't listen while it speaks). `checkResponses` reports the problems, and
  `make test` checks that the demo says every response and no others.

```js
import {Responses} from './lib/responses.js';

const responses = new Responses(model, {'styles': ['short']});
say(responses.text('going', {'page': 'your account balance'}), responses.speech());  // "Your account balance."
```

The demo's `?style=` turns on a style, and `?date=2027-01-10` says things as they'll be said that day, to preview a
campaign: there, "transfer 50 dollars to savings" gets "Transfer 50 dollars to savings. Happy Save More Month!"


## Results

Measured on an Apple M3 Max. The test voices are macOS's synthetic English voices: 8 accents by default, and 28
(including the older robotic ones) for held-out measurements.

**Held-out phrasings.** An agent that saw only the choice model (each command's description and examples, not the
match model) wrote 189 phrasings of the 13 commands and 40 "none" remarks, including traps like "I should check my
balance later" (`test/bank-heldout.json`). Spoken by 28 voices, 6,412 utterances, at the default threshold (60%):

| Match model | Method | Commands acted on correctly | Wrong command | "None" acted |
| --- | --- | --- | --- | --- |
| Hand-written (2,912 phrases) | audio, then text | 13% | 0% | 0% |
| Skill-written (198,640 phrases) | audio | 60% | 1% | 1% |
| Skill-written | text only | 44% | 0% | 0% |
| Skill-written | audio, then text | 60% | 1% | 1% |

- **Coverage is the lever.** The skill-written patterns contain 70% of the held-out phrasings. Those were acted on
  correctly 86% of the time across all 28 voices; the others, 1%. The misses are mostly heard right but not listed
  ("go to the dashboard", "change my password", "let me in").
- **Audio beats text.** Scoring the audio against the patterns is 16 points better than matching the transcript to
  the same patterns: it recovers misheard words ("Hell." for "help"). The text fallback added nothing here - its
  exact phrases are the ones the audio already scores; only gap patterns could add to it.
- **False triggers.** "hmm" heard as "home" (7 of 28 voices), "uh huh" as home (1), and "can you help me carry the
  groceries in" as help (4). The skill now asks for filler "none" cases, so the held-out fillers are no longer unseen.

**Development cases** (`test/bank-dev.json`, written with the match model - with amounts, payees, weather, the
settings commands, the social commands, and answers; 8 voices): 95% correct (audio alone 94%, text alone 80%), 5 of
512 "none" cases acted (2 of 96 with a question open). By voice, from 80% (Grandma, UK) to 100% (Samantha); the misses are mostly mishearings ("transfer" heard
as "grads for"). The social commands are 96-100% correct; before the filler rule, "hmm" acted as "thanks" and "huh" as
"greeting", doubling the "none" cases that acted.

**Numbers.** Audio scoring finds numbers the transcript gets wrong: "Transfer 250 dollars to savings" was heard as
"Transfer to 150" by 6 of 8 voices, and the audio scoring chose 250 for 4 of them. A test match model of bets and
volume (`test/models/slots.json`) is 79% correct with 8 voices; its short commands ("bet 50") are the hardest.

**Speed.**

- **End of speech to choices:** 77-382 ms in the browser session; the slowest is "transfer 75 dollars to Mom" (46
  decoder steps through the amount and payee). The voice detector first waits 0.5 s of silence to decide speech has
  ended.
- **Streaming encoder:** 167 ms per second of audio, 17% of a core while speaking.
- **Model:** loads and expands in about 0.1 s from a local file. Memory is about 150-200 MB, with the weights as
  float32 for speed.

**Headless Chrome** (`make browser-test`). A WAV file stands in for the microphone, through the full path:
AudioWorklet, resampling, voice detection, worker, choice, action, and spoken reply. The session's 14 utterances are
all correct: balance (redirected to sign-in), sign in, transactions, deposits, a remark (no action), "transfer 75
dollars to Mom" and "never mind" over its question, "transfer money" with "twenty dollars", "to my dad", and "yes",
"help" and "no thanks", and log out. Other sessions checked "pay the rent" ("sixteen fifty", "no", then "transfer
1,600 dollars" on the form, and "yes"), three near misses followed by the help offer ("yes"), frustration ("no"), the
reply styles, a campaign date, and the weather (a fixed test location, with Open-Meteo's real data).
Safari and Firefox are not tested.

## Limits

- **English only**, like the model.
- **Phrasings:** the audio scores only the match model's phrasings; others need the text fallback, which needs the
  model to hear them right. The `voice-match-model` skill writes the phrasings, and the validator measures them.
- **Test voices:** they are synthetic. Real microphones, rooms, and accents need testing.
- **Noise:** the voice detector is energy-based, so steady noise or a TV can start an utterance. The command scoring
  rejects off-topic speech, but confirm consequential actions with a question.
- **Barge-in depends on the device's echo cancellation**, which the tests can't measure - they simulate her echo.
  Headless Chrome's echo cancellation garbles speech that overlaps hers ("transfer money" was "good morning"), so the
  browser test of barge-in turns it off (`?echoCancellation=off`, as with headphones). Try both on a real device.
- **Her own words, said over her, don't count**: "sign in" while she says "Please sign in first" is taken as her
  echo - say it after she stops. Two voices at once also garble words: "two hundred" over her "...like to transfer"
  was "to 100".


## Development

- **`node test/validate.mjs <cases.json>`** - validates a match model: static checks, the text matcher, then the
  cases spoken by macOS voices (8 by default, `--voices=all` for 28) - audio, text, and combined - with the failing
  phrases and what the model heard. `--commands=<file>` (repeatable) compares match models. Spoken audio is cached in
  `test/cache/`.
- **`node test/probe.mjs "<phrase>"...`** - speaks phrases with every voice and shows what the model heard and chose.
- **`make test`** - the unit tests: the responses, the demo's responses check, and barge-in's echo removal.
- **`node test/echo.mjs`** - measures barge-in: answers over her voice, at several echo levels (see above).
- **`make validate`** - validates the demo's match model with its dev cases (`test/bank-dev.json`), 8 voices.
- **`make heldout`** - measures it on the held-out cases (`test/bank-heldout.json`), 28 voices. Don't read the
  held-out cases when writing patterns, or they stop measuring anything.
- **`make browser-test`** - runs scripted sessions in headless Chrome, with a WAV file as the microphone (macOS): the
  main one, and one that talks over her replies.
- **`make reference-check`** - checks the JavaScript model against PyTorch on the LibriSpeech sample: identical
  tokens in float32, a streaming encoder identical to the whole-utterance encoder, and int8's word error rate. It
  also checks the JavaScript tokenizer against Hugging Face's. It needs a Python with torch, transformers, numpy,
  soundfile, pyarrow, and tokenizers (`PYTHON=...`).
- **`node test/debugPath.mjs`** - shows where a phrase's probability goes, token by token.
- **`make clean`** - removes the downloads and everything built.


## Files

- `index.html`, `app.js`, `style.css` - the demo site
- `commands.json` - the demo site's choice model and match model
- `responses.json` - the demo site's responses and styles
- `lib/voice.js` - the page API (`VoiceCommands`)
- `lib/responses.js` - spoken responses, with styles (`Responses`)
- `lib/worker.js` - the worker: the model, and the microphone's audio
- `lib/listener.js` - listening: voice detection, encoder, choices, transcript, and her echo
- `lib/capture.js` - the microphone audio worklet
- `lib/moonshine.js` - the speech model
- `lib/chooser.js` - command scoring and the text fallback
- `lib/audio.js` - resampler and voice detector
- `build/buildModel.mjs` - downloads the model and builds the int8 model files
- `build/compileCommands.mjs` - the command compiler and tokenizer
- `build/serveHttps.py` - `make run-https`'s server
- `.claude/skills/voice-match-model/` - the skill for writing match models
- `test/` - the validator, the browser test, the unit tests, and the reference checks; `test/bank-dev.json` and
  `test/bank-heldout.json` - the demo's dev and held-out cases; `test/models/` - a test match model with number slots
  (bets and volume)


## License

MIT - see `LICENSE`. The model weights are
[Moonshine streaming tiny](https://huggingface.co/moonshine-ai/moonshine-streaming-tiny) by Moonshine AI (Useful
Sensors), MIT License. They are downloaded at build time. [PicoVox](https://github.com/craigahobbs/picovox) is MIT
License.


