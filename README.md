# Voice commands for static web sites

[![Responsible Maintenance](https://craigahobbs.github.io/responsible-maintenance/badge.svg)](https://craigahobbs.github.io/responsible-maintenance/)

A static web page you can talk to. It listens to the microphone for a site's fixed set of commands: it hears each
utterance as text, with a small speech recognizer that favors the site's phrases, and acts on the command whose
phrase patterns match the text. Commands can take numbers ("transfer 50 dollars"). Speech recognition runs in the
page, in a worker, in plain JavaScript (no WebAssembly, no WebGPU) - [PicoHear](https://github.com/craigahobbs/picohear),
1.4 MB served. No audio leaves the computer.

The demo site is "Demo Bank", a fictional bank with no real accounts. Say "show me my account balance" and it says
"Please sign in first"; say "sign in" and it continues. Say "transfer 500 dollars to Mom", or "what's the weather" -
the weather is real, from [Open-Meteo](https://open-meteo.com/) (it asks for your location). It says what it does in a female voice, with
[PicoVox](https://github.com/craigahobbs/picovox) (speech synthesis in the page, also plain JavaScript).


## Run it

```sh
make run
```

Open http://localhost:8000/demo/ and click "Turn on voice". The microphone needs `localhost` or HTTPS. `make run` serves to
the network too (`BIND=127.0.0.1` for this computer only), so another device can load the page at the computer's
address - but not listen. For that, use HTTPS:

```sh
make run-https
```

It makes a self-signed certificate for the computer's network address (`build/https/`), and serves at
https://192.168.1.66:8443/demo/ (your address - `HOST=...`, `HTTPS_PORT=...`). Each device warns about the certificate
once: in Chrome, "Advanced" and "Proceed"; in Safari, "Show Details" and "visit this website".

`make run` compiles the demo's `demo/commands.json` to `demo/commands.js`, and installs PicoHear and PicoVox
(`npm install`). You need
Node.js 22 or later and Python 3 (for `http.server`). Until PicoHear is published, it comes from a checkout beside this
one (`../picohear`); npm copies it into `node_modules` (`install-links`, in `.npmrc`), so the directory has no links,
and make copies it again when it changes.

To publish the site, run `make app`, then upload `build/app/` to any static host: the demo (`demo/`), the library
(`lib/`), and PicoHear and PicoVox (in `node_modules/`, as the page's import map has them). The generated files are not
in git. PicoHear's model is in its code - a 2.8 MB module, 1.7 MB with brotli or gzip.


## How it works

- **Hearing** ([PicoHear](https://github.com/craigahobbs/picohear), MIT License). A 1 MB network (4-bit weights)
  hears speech sounds (phones) every 20 ms, and a decoder finds the words - 40,000 of them, with a language model -
  written as text, numbers in digits: "transfer 75 dollars to mom". It hears a whole utterance when it ends, in about
  5% of the utterance's length.
- **Expected phrases.** `tools/compileCommands.js` expands the phrase patterns into the site's expected phrases - its
  commands', prefixes', and suffixes', with slot values filled in, and the filler sounds - and makes them into a
  phrase model (the compiled commands module): each word's phones (PicoVox's pronunciation), and how often each word follows
  another - a prefix's last word followed by a command's first ("can you transfer"), and a command's last word by a
  suffix's first ("help please"), less often than the command ends. The recognizer mixes it into its language model,
  so a command's words are heard more readily than others; a word that is only in the patterns (a name) is added to
  its vocabulary.
- **Matching** (`lib/chooser.js`). What was heard is matched to the active commands' regular expressions, compiled
  from the same patterns - exact phrases first, then patterns with gaps ("... balance"). The match has the slots'
  values: `{amount: 500, payee: "Mom"}`.
- **Context.** Commands under a page's command are active only on that page (and the pages under it). Only the active
  commands match.
- **Help** (`spokenHelp` in `lib/chooser.js`). What can be said now, as a sentence - from each command's and
  question's `help`: an open question's answers, then the page's commands, then the top-level ones.
- **Filler sounds.** "Hmm", "uh", "um" are expected phrases, so they're heard as themselves, and a filler sound never
  acts.
- **Spoken replies.** The demo says what it does, in the response styles on now (see below). Its own words are taken
  out of what's heard over it (see Talking over her) - keep replies short: a person waits for one to end, and what
  they say over it is heard less well.
- **Dictation** (`lib/listener.js`). A page can also take free speech - a message, say (see Dictation below). The
  recognizer then hears the utterance a second time as general speech, without the site's phrases: PicoHear keeps the
  network's last pass, so only its decoder runs again.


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
        {"id": "balance", "description": "show the account balances", "help": "check your balance",
            "examples": ["show my balance"],
            "phrases": ["[my] [account] balance", "<show> my [account] balance", "how much money do I have"]},
        {"id": "transfer", "description": "open the transfer form, optionally with an amount",
            "examples": ["transfer {amount:1-10000} dollars"], "commands": [
                {"id": "cancelTransfer", "description": "on the transfer page, cancel it", "help": "cancel the transfer",
                    "examples": ["cancel the transfer"]}
        ]}
    ]
}
```

| Pattern | Meaning |
| --- | --- |
| `[words]` | optional |
| `(a \| b)` | a choice |
| `<name>` | a word group from `words` |
| `...` | a gap of up to 3 words |
| `{name:a-b}` | a number from a to b (its range is required); `${name:a-b}` for "$50" |
| `{list}` | one of a list's values (`"lists": {"payee": {"Mom": "[my] (mom \| mum)"}}`) |
| `{list=V}` | a fixed value, without words: `save <amount> {payee=Savings}` has payee "Savings" |

The compiler checks the tree's shape - each key and its value's type - and says where a mistake is: `Command
"balance" has the unknown key "phrase"`. A phrase is one command's among the commands active together (a page's and the
top-level ones, say), so pages apart can share one ("next"), as can two questions' answers.

**Help.** A command's `help` is what spoken help says of it, after "you can" - "check your balance". Give it to the
commands worth mentioning; the others (thanks, a greeting) aren't. A command with the ID `help` is the site's help.

**Pages.** A page's commands are the children of its command (`voice.setContext(id)`), and the children of the commands
above it - a page under another has that page's commands, too. A command with child commands and no phrases is a page
that isn't said: its children are active only there, without another page's commands (a page reached from a list, say,
without the list's "open item 3").

**Questions.** A site's questions go in `questions`, each with its answers - commands that are active only while the
page asks that question (see Conversations below):

```json
"questions": [{"id": "yesNo", "description": "a yes-or-no question", "help": "say yes or no", "answers": [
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

Compile the site's `commands.json` (see Define commands) to a module - code the page imports, as PicoHear's model is:

```sh
npx voice-commands-compile commands.json commands.js
```

```js
import {VoiceCommands} from 'voice-commands';
import commands from './commands.js';

const voice = new VoiceCommands(commands);
voice.addEventListener('transcript', ({detail}) => console.log(detail.text, detail.match));  // every utterance
voice.addEventListener('choice', ({detail}) => run(detail.id, detail.values));  // act - {amount: 50}
voice.setContext('transactions');  // the current page's command ID
voice.speaking(text, playback.finished);  // the page is saying text - you can talk over it
button.onclick = () => voice.start();  // from a click, for microphone permission
```

A `choice` is the command the transcript matches (`source: "voice"`). `VoiceCommands.microphones()` and the
`deviceId` option (and property) choose the microphone. `voice.help()` says what can be said now - the open question's
answers, the page's commands, then the rest. `voice.stop()` stops listening; `voice.cancel()` closes an open question
or dictation (null).

**Errors.** An `error` event has a `code` and a `message`: a start that fails - `insecure` (the microphone needs HTTPS
or localhost), `denied` (no permission), `microphone` (none, or it failed), or `load` (the worker or PicoHear didn't
load) - and the next start tries again; a microphone that `disconnected` (listening stops) or went silent (`muted`); and
an error hearing (`worker`).

**Without a bundler**, the page's import map names the packages - and the worker, which has no import map, imports
PicoHear by the URL the page's map gives it (a bundler resolves it instead):

```html
<script type="importmap">
{"imports": {
    "picohear": "./node_modules/picohear/lib/index.js",
    "picovox": "./node_modules/picovox/lib/index.js",
    "voice-commands": "./node_modules/voice-commands/lib/index.js"
}}
</script>
```

The package exports `VoiceCommands`, `Responses` (spoken responses with styles - see below), and `spokenHelp`.

## Dictation

A page can take free speech - a chat message, a note - as well as commands:

```js
const dictated = await voice.dictate({'commands': ['stop', 'help']});  // {text, source: 'voice', seconds, ms}, or null
```

The next utterance is the text, heard with PicoHear's general language model - not the site's phrases, which would
make every sentence sound like a command. While dictation is open:

- only its commands act (an exact match of the whole utterance - "stop"), and one that does closes it (null - its
  `choice` event follows) - but help, which says what can be said and leaves it open;
- speech may pause for a second before it ends (a command ends after half a second), and go on for 30 seconds - it's
  heard when it pauses for half a second, as a command is, so its text is ready when it ends;
- a filler sound ("hmm") leaves it open, and so does speech over the page's own (her echo garbles it) - only its
  commands act then;
- it has no timeout unless it's given one (`timeout`, after the `after` promise settles, as a question's);
- it and a question are never open together - each closes the other - and it closes when listening stops (null).

`voice.answerDictation(text)` gives it typed text. Each transcript has the dictated text (`dictation`, null if none), and the
`dictation` event says when it opens and closes (`{open, text}`). PicoHear's general recognition is rough - 18% word
error on people reading books - so show the text, and let the person fix it, where it matters.

## Conversations

A site can ask a question and listen for the answer - while it asks:

```js
const said = say('Transfer 50 dollars to Mom. Send it?');
const answer = await voice.ask('yesNo', {'after': said});  // {id: 'yes', ...}, or null
```

While the question is open, its answers are active along with the other commands - an answer resolves the promise
(as an `answer` event, not a `choice`); another command closes the question (null) and acts, so a person can ignore
the question - except help, which says the question's answers and leaves it open; and the question closes 8 seconds
after the page last spoke, without an answer. `voice.answer('yes')` answers from a button. Few answers active means
accurate answers - in the dev cases, "yes" is 80% correct ("yeah" and "yep" are heard as "yet" or "you"), "no" 93%,
amounts 92% (with the right value), and payees 83%.

The demo's conversations:

- **Help.** "Help" or "what can I say" says what you can say now (`spokenHelp`). On the transactions page: "Here you
  can show only deposits, show only withdrawals, or show them all. And anywhere, you can check your balance, transfer
  money, get the weather, change your settings, or sign out." - sign in instead, when you're signed out. While she
  asks how much to transfer: "You can say an amount, like 50 dollars, or cancel the transfer." - and the question
  stays open for the answer.
- **Transfers.** A transfer asks for what wasn't said, then confirms: "transfer money" - "How much would you like to
  transfer?" - "fifty dollars" - "Who should I send it to?" - "my mom" - "Transfer 50 dollars to Mom. Send it?" -
  "yes". "Pay the rent" knows the payee (the landlord) and asks how much; "save 50 dollars" knows both. "No" leaves
  the form, where "transfer 60 dollars" changes it and asks again; "never mind" cancels it at any question. The
  answers are questions with slots - an amount (`howMuch`) and a payee (`toWhom`).
- **Help when it's going badly.** Frustration ("you're useless") gets "Sorry about that. Would you like some help?".
  After three near misses in two minutes she asks "Having trouble? Would you like some help?" - until you decline, for
  the visit. A near miss is an utterance that didn't act but seems meant as a command: it began like a command's phrase
  ("Show me my mortgage" - at least two words, and half of them, go as the site's phrases go). On the dev cases, 80 of
  463 "none" utterances count - "how much money do you have", "is the bank open on Sunday", "I'll sign in later".

The caption shows the question with Yes and No buttons. A question closes when you leave the page some other way, so
a late "yes" can't send a transfer you walked away from.

## Talking over her (barge-in)

You can answer before she finishes ("Transfer 50 dollars to Mom. Send-" "Yes."), or give a new command: a command or
answer that acts stops her. The page tells the voice commands what it's saying (`voice.speaking(text, finished)`),
and the microphone stays on.

The microphone hears her too, unless you wear headphones - echo cancellation takes out most of her voice, but not
always all of it. So while she speaks:

- speech must be 10 dB louder to count - louder than the room's noise, and than the least level that counts in a
  quiet room - so a quiet echo of her doesn't start an utterance or keep one going;
- her words are taken out of what was heard over her speech - words in common with what she's saying, in runs of two
  or more, allowing for mishearing ("signed" heard as "sign");
- only an exact command or answer in the rest acts: "Transfer 50 dollars to Mom. Yes. Shall I send it?" is "yes", and
  her own "send it" is nothing.

`node tools/echo.js` measures it: her voice (PicoVox), with a room's reflections, mixed at several levels under the
test voices' answers that start 60% of the way through her question, as she ends, or after her (8 voices, 14 answers
to 4 questions), through the page's listening pipeline and its rule for acting:

| Her echo | Answers at 60% (correct, and cut her off) | as she ends | after her | Her 81 responses and 4 helps alone |
| --- | --- | --- | --- | --- |
| none (headphones) | 89%, 44% | 88% | 90% | - |
| -30 dB | 90%, 44% | 90% | 89% | none acted |
| -20 dB | 80%, 20% | 82% | 92% | 1 acted |
| -10 dB | 66%, 0% | 78% | 90% | 2 acted |
| 0 dB (no echo cancellation) | 48%, 0% | 82% | 90% | 1 acted |

Her echo acted only at -20 dB and louder: her greeting "I'm Demo Bank's voice assistant" heard as "I'm done a bank's
voice assistant" ("I'm done" is a goodbye) or as a transfer, a weather report as a greeting, and once her spoken help,
which names commands ("... change your settings"), as settings. The 10 dB raise matters: without it, answers at 60%
were 81% correct at -30 dB, 12% cut her off, and her echo acted once. In a quiet room (`--noise=-75`: the table's room
is -55 dBFS), her echo at -30 dB doesn't act either (at -20 dB, her greeting twice), and answers at 60% are 91%
correct, 42% cutting her off. The louder her echo, the less an answer over her is understood (two voices at
once), and above -20 dB, the utterance doesn't end until she does - the answer acts as she stops. Turn barge-in off
with the demo's "Let me talk over her" (Advanced) if she hears herself; `bargeIn: false` ignores the microphone while
the page speaks.

**"Stop" over her.** Her own words are taken out of what's heard over her - so "stop" said over help that says "you can
say stop" would be nothing. The `stopCommands` option lists the commands that stop her: said over her, they act on an
exact match of all that was heard - on any page, a page without them too - even when she says their words. Her own echo can act, too, so list only commands
that do no harm when they act - stopping her.

## The demo's voice button

The demo shows one way to present it: a voice button in the header - a microphone orb that turns blue while
listening, with a ring that follows your voice and bars while it speaks - and captions under it with what it heard
and what it said, for a few seconds. The "Advanced" panel (collapsed at first) has the microphone, barge-in ("Let me
talk over her"), what was heard, and the history.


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
  has at most 15 words (about five seconds - `maxWords` changes it). `checkResponses` reports the problems, and
  `make test` checks that the demo says every response and no others.

```js
import {Responses} from './lib/responses.js';

const responses = new Responses(model, {'styles': ['short']});
say(responses.text('going', {'page': 'your account balance'}), responses.speech());  // "Your account balance."
```

The demo's `?style=` turns on a style, and `?date=2027-01-10` says things as they'll be said that day, to preview a
campaign: there, "transfer 50 dollars to savings" gets "Transfer 50 dollars to savings. Happy Save More Month!"


## Results

Measured on an Apple M3 Max, with PicoHear's network trained only on speech whose license allows it (people reading, and
PicoVox's, Phonon's, and Kokoro's voices). The test voices are macOS's synthetic English voices - PicoHear never trained
on them: 8 accents by default, and 28 (including the older robotic ones) for held-out measurements. An earlier
PicoHear network, which trained on other macOS voices (their license is for personal, non-commercial use), heard these voices
better - its results are in parentheses.

**Development cases** (`test/bank-dev.json`, written with the match model - with amounts, payees, weather, the settings
commands, the social commands, and answers; 8 voices): 87.4% correct (92.1%), 7 of 2,416 a wrong command, and 3 of 512
"none" cases acted (2) - "how much money do you have" heard as "how much money do I have", "can you hear me" as "can you
home", and "um" as "no". By voice, from 73% (Grandma, UK) to 96% (Samantha, US). The misses are mishearings - a plural's
ending ("withdrawals" heard as "withdrawal"), and short words: "help" (87% correct) as "hell", "thank you" as "send
you", "yeah" and "yep" as "yet"; the social commands are 61-92% correct. Moonshine streaming tiny (44M parameters, 49
MB), which this replaced, was 95% correct, scoring the audio against the phrases.

**Held-out phrasings.** An agent that saw only the choice model (each command's description and examples, not the
match model) wrote 189 phrasings of the 13 commands and 40 "none" remarks, including traps like "I should check my
balance later" (`test/bank-heldout.json`). Spoken by 28 voices, 6,412 utterances: 57% acted on correctly (66%), 2% a
wrong command, and no "none" remark acted (Moonshine: 60%, 1%, and 1%). The older robotic voices are the hardest
(Kathy 41%, Ralph 40%); the 8 default voices 62% (64%). Coverage is the lever: Moonshine's measurements
found the match model contains 70% of the held-out phrasings, and the phrasings it lacks almost never work.

**Numbers.** "Transfer 75 dollars to Mom" is heard as "transfer 75 dollars to mom" - the recognizer writes numbers in
digits. A test match model of bets and volume (`test/models/slots.json`) is 89% correct with 8 voices (93%;
Moonshine: 79%) - "I'll bet 75" is heard as "I ll bet 75"; its short commands ("bet 50") are the hardest.

**Speed.** From the end of speech to the action: 80-170 ms in the browser session (hearing and matching - the
voice detector first waits 0.5 s of silence to decide speech has ended). From a local server, the page is ready to
listen 0.2-0.3 s after it starts loading - downloading, expecting the site's phrases, and a warm-up.

**Headless Chrome** (`make browser-test`). A WAV file stands in for the microphone, through the full path:
AudioWorklet, resampling, voice detection, worker, hearing, matching, action, and spoken reply. All 14 of the
session's utterances are correct: balance (redirected to sign-in), sign in, transactions, deposits, a remark (no
action), "transfer 75 dollars to Mom" and "never mind" over its question, "transfer money" with "what can I say"
(help, the question left open), "twenty dollars", "to my dad", and "yes", "what can I do here", and log out. The barge-in
session's 6 are correct. Safari and Firefox are not tested.

## Limits

- **English only**, like the recognizer.
- **Mishearing:** a command acts only if what was heard matches a pattern, and the recognizer is small - short words
  and word endings are its weak spots. The `voice-match-model` skill writes the phrasings, and the validator measures
  them.
- **Test voices:** they are synthetic (PicoHear never trained on them - it hears people better than an earlier network
  that trained on other macOS voices, but these voices worse). Real microphones, rooms, and accents need testing.
- **Noise:** the voice detector is energy-based. It ignores a room's rumble and hum (below 150 Hz), and a click doesn't
  hold an utterance open, but a TV or other loud, changing sound can start an utterance or keep one from ending.
  Off-topic speech rarely matches a command, but confirm consequential actions with a question.
- **Barge-in depends on the device's echo cancellation**, which the tests can't measure - they simulate her echo.
  Headless Chrome's echo cancellation garbles speech that overlaps hers, so the browser test of barge-in turns it off
  (`?echoCancellation=off`, as with headphones). Try both on a real device.
- **Her own words, said over her, don't count**: "sign in" while she says "Please sign in first" is taken as her
  echo - say it after she stops.


## Development

Voice commands is developed using [javascript-build](https://github.com/craigahobbs/javascript-build#readme):

```sh
make commit      # tests, lint, docs, 100% coverage, and the site (build/app/)
```

- **`make test`** - the unit tests (`test/`, in jsdom for the demo): the demo, the page API, the worker, listening,
  dictation, matching, barge-in's echo removal, audio, the responses (and that the demo says every response and no
  others), and the command compiler.
- **`node tools/validate.js <cases.json>`** - validates a match model: static checks, the text matcher, then the
  cases spoken by macOS voices (8 by default, `--voices=all` for 28), heard and matched - with the failing phrases and
  what was heard. `--commands=<file>` (repeatable) compares match models. Spoken audio is cached in `build/cache/`.
- **`node tools/echo.js`** - measures barge-in: answers over her voice, at several echo levels (see above).
- **`make validate`** - validates the demo's match model (`demo/commands.json`) with its dev cases (`test/bank-dev.json`), 8 voices: it
  passes with 90% correct and at most 1% of the "none" cases acted (about five minutes - PicoHear's current network,
  87% and 0.6%, doesn't pass; an earlier one did, 92% and 0.4%).
- **`make heldout`** - measures it on the held-out cases (`test/bank-heldout.json`), 28 voices. Don't read the
  held-out cases when writing patterns, or they stop measuring anything.
- **`make browser-test`** - runs scripted sessions in headless Chrome, with a WAV file as the microphone (macOS): the
  main one, and one that talks over her replies. `PORT=...` if 8000 is taken.
- **`make clean`** - removes everything built, the speech cache too.


## Files

- `demo/` - the demo site: `index.html`, `app.js` (`main(window)`), `style.css`, `commands.json` (its choice model and
  match model), and `responses.json` (its responses and styles)
- `lib/index.js` - the package's exports
- `lib/voice.js` - the page API (`VoiceCommands`)
- `lib/responses.js` - spoken responses, with styles (`Responses`)
- `lib/worker.js` - the worker: PicoHear, and the microphone's audio
- `lib/listener.js` - listening: voice detection, hearing, matching, dictation, and her echo
- `lib/capture.js` - the microphone audio worklet
- `lib/chooser.js` - matching, and her echo's removal
- `lib/audio.js` - the voice detector
- `tools/compileCommands.js` - the command compiler (`voice-commands-compile`): the regular expressions, and the
  expected phrases
- `tools/validate.js`, `tools/echo.js`, `tools/browserTest.js` - the validator, the echo measurement, and the browser
  test (with `tools/voices.js`, `tools/wav.js`, and `tools/makeSession.py`)
- `tools/serveHttps.py` - `make run-https`'s server
- `.claude/skills/voice-match-model/` - the skill for writing match models
- `test/` - the unit tests; `test/bank-dev.json` and `test/bank-heldout.json` - the demo's dev and held-out cases;
  `test/models/` - a test match model with number slots (bets and volume)


## License

MIT - see `LICENSE`. [PicoHear](https://github.com/craigahobbs/picohear) and
[PicoVox](https://github.com/craigahobbs/picovox) are MIT License; PicoHear's model card has its training data's
licenses.


