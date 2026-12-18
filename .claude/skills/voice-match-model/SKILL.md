---
name: voice-match-model
description: Write, improve, and validate a voice-commands match model - the phrase patterns in a site's commands.json - from its choice model (each command's description and a few examples). Use when adding or changing a site's voice commands, when spoken commands are missed or trigger wrongly, or when asked to make or test a match model.
---

# Writing a voice match model

A site's `commands.json` holds two things:

- **The choice model** - the site author's: `site` (who visits and why), `lists` (the site's named values, such as
  payees), and the command tree - each command's `id`, `description`, a few `examples`, and child `commands` (active
  only on their parent's page).
- **The match model** - yours: the `words`, `prefixes`, `suffixes`, and each command's `phrases` - every way people
  will say each command, as patterns. The examples are patterns of the match model, too.

The match model is only as good as its tests, so writing one means writing its test cases and validating it with
spoken audio before you're done.


## How matching works - what it means for patterns

The page has a small speech model. When someone stops speaking:

1. **Audio matching (primary).** The model scores every phrase of the active commands against the audio, and the top
   command acts if it is likely enough (the page's minChoice, 0.6 by default). A phrase must be the **whole
   utterance** - "can you show me my balance" matches only if the "can you" is a prefix (or in the phrase). This
   is robust to mishearing: "help" heard as "Hell." still scores as help.
2. **Text fallback.** Otherwise the transcript (what the model heard) is matched to the patterns as text - exact
   phrases first, then phrases with gaps (`...`). It catches phrasings the patterns cover only with gaps, but fails
   when the model mishears.

So:

- **Cover whole utterances.** Put the wrappers people add to any command in `prefixes` and `suffixes` (politeness,
  "I want to", "can you"), and the forms of each command in its `phrases`.
- **The phrase count multiplies.** Every command phrase is expanded with every prefix and suffix: 7 prefixes and 4
  suffixes make each phrase 40 phrases (with none of each). Identical endings are merged, so the graph stays small,
  but keep the expanded phrases under about 300,000 (the compiler prints the count) so compiling stays quick - prefer
  a few separate patterns to long chains of optional groups (`[<show>] [my | the] [recent] (...)` multiplies fast).
  One prefix and one suffix at most: "okay, can you show..." isn't covered.
- **Short commands are the hardest to hear.** A one-word command ("bet", "fold") is misheard more than a phrase; give
  people longer ways to say it, too. Short commands also score well on filler sounds: "thanks" and "hi" acted on
  "hmm" and "huh" until the page learned to wait for the transcript of a short utterance and ignore a filler sound.
- **People talk to a voice assistant like a person.** Give the site social commands - greetings, "how are you",
  thanks, compliments, goodbyes, and frustration ("you're useless", "that's not what I said") - so it answers
  them instead of staying silent, and an apology with a pointer to help is the right answer to frustration. Add
  near-miss "none" cases for them: "he's an idiot", "bye Mom, see you tonight", "thanks for dinner, honey".
- **Phrases that begin everyday sentences can fire.** The command prior makes a phrase likely when the model gives
  any chance that the utterance ends there: "can you help me" fires on "can you help me carry the groceries" when
  the end of the sentence is unclear. Avoid commands that are the start of common requests to people, and test with
  such none cases.
- **One owner for each phrase, across the whole tree.** A phrase can't belong to two commands, even a child command
  and a top-level one. If "show my spending" is the withdrawals filter, it does nothing on the home page.


## Pattern syntax

| Syntax | Meaning | Example |
| --- | --- | --- |
| `[words]` | optional | `show [me] my balance` |
| `(a \| b)` | a choice | `(sign \| log) in` |
| `<name>` | a word group from `words` | `<show> my balance` |
| `...` | a gap of up to 3 words - text fallback only | `... help ...` |
| `{name:a-b}` | a number slot, a to b (default 0-1000); `${name:a-b}` for "$50" | `bet {amount:1-500}` |
| `{list}` | a list slot - one of the list's values, a word of its own | `transfer to {payee}` |
| `{list=V}` | a fixed value - no words, but the choice has the value | `save <amount> {payee=Savings}` |

Choices nest: `(show [me] | let me see)`. Choices and optional groups are whole words - write `(I've | I have)`, not
`I('ve | have)`. Apostrophes are kept ("what's"); case and punctuation don't matter.

**Numbers.** The model writes numbers as digits or words ("25", "twenty five"), with commas ("1,200"), and money
with a dollar sign: "500 dollars" is often "$500". So write amounts as `(${amount:1-10000} | {amount:1-10000}
dollars)` - a word group helps. Give every phrase with a slot the same continuation where you can: each different
continuation after a slot gets its own copy of the slot's number graph (the compiled size shows it).

**Questions.** If the site asks questions, write each question's answers under `questions` (`{"id": "yesNo",
"description": ..., "answers": [...]}`). Answers are active only while the page asks, along with the other commands,
and they don't get the prefixes and suffixes - write "yes please" and "no thanks" into the answers. An answer's
phrases must not be another command's: "send money" is a transfer, "don't do it" cancels one. An answer can have
slots - "How much?" is answered by `"[make it | how about] <amount>"`, "To whom?" by `"[to] {payee}"` - so a page can
ask for a value a command left out. Test answers with dev cases (their context is the question), commands said while a
question is open (`{"phrase": "never mind", "question": "howMuch"}` - on the command's page, with the question open),
and "none" cases with a question open (`{"phrase": "let me think", "context": "transfer", "question": "howMuch"}`).
People answer while she's still asking (barge-in), and the page takes her own words out of what it hears over her
speech - so an answer made only of the question's words ("send it" over "Send it?") counts only after she stops. Give
each question answers that aren't in it ("yes", "go ahead"), and test answers over her with `node test/echo.mjs`.

**Fixed values.** When a phrase implies a value without saying it, give it with `{list=Value}`: "save 50 dollars"
is a transfer to savings (`"(save | deposit) <amount> {payee=Savings}"`), and "pay the rent" is to the landlord.
Otherwise the page can't tell "save 50 dollars" from "transfer 50 dollars" (which should ask "To whom?").

**Lists.** The choice model's `lists` name the values a slot can take, each with a pattern for how people say it:
`"payee": {"Mom": "[my] (mom | mum | mother)", "Landlord": "[the | my] landlord"}` - the choice's value is the name
("Mom"). Think of regional words (British voices say "mum") and the forms with "my" and "the".


## The procedure

### 1. Model the users

Read the choice model and write down, briefly, before any patterns:

- **Who they are and what they want** on this site - the goals behind each command, not just its name. A bank
  customer wants to know "how much do I have"; "balance" is the site's word for it.
- **Their words.** The site's vocabulary and theirs: synonyms (activity, history, statement for transactions;
  spending, purchases, charges for withdrawals), casual forms, and goal phrasings ("where did my money go").
- **Their state.** Which page they are on (child commands are active only there), and how they feel - confused
  people say "I'm lost", "what do I do", "help me".
- **How people talk to a voice interface.** Terse (a bare noun: "balance", "help"), imperative ("show my
  transactions", "take me to settings"), questions ("what's my balance"), wants ("I want to transfer money"),
  polite ("can you please..."), and filler ("okay, show...").

### 2. Write the development cases - before the patterns

Write `test/<site>-dev.json`: about 10 to 15 phrasings per command, spread over the forms above, plus 30 or more
"none" cases - **near misses** that use the site's words but aren't commands ("I should check my balance later",
"did you transfer the rent?", remarks to someone else), **fillers and sounds** ("hmm", "uh huh", "um", "okay",
"what?" - short sounds can score as a short command: "hmm" as "home"), and everyday remarks. Write them from the users' mindset, not
from your patterns, and don't change a case to make it pass.

```json
{"commands": {"balance": ["what's my balance", "balance"], "transfer": [{"phrase": "send 50 dollars", "values": {"amount": 50}}]},
 "none": ["I should check my balance later", "what's for dinner"]}
```

**Held-out cases.** If the site has a held-out set (`test/<site>-heldout.json`), never read it - it is for the final
measurement only. If you can start another agent, have it write one from the choice model alone (it must not see your
patterns or dev cases).

**More coverage - the biggest lever.** Passing your dev cases is not enough - they share your blind spots. On the demo
site, a match model that passed its dev cases at 94% contained only 70% of independently written phrasings, and the
phrasings it lacked almost never worked (the ones it had worked 86% of the time, across 28 voices). After the first
spoken pass, write a second batch of phrasings from the user model (not by reading your patterns) and check them with
`--text`; add the forms they show are missing - the site's other words for things ("dashboard", "password", "money
in"), the terse forms ("stop", "let me in"), and the ways people ask how to do something ("how do I transfer
money"). If you can start another agent, have it write the second batch.

### 3. Write the match model

- `words` - the site's shared groups: verbs of showing and going ("show [me] | let me see | pull up | take me to |
  open | go to"), and noun synonyms.
- `prefixes` and `suffixes` - the wrappers for every command: "please", "(can | could | would) you [please]", "I
  (want | need | would like | 'd like) to", "let me", "can I", "now", "okay"; "please", "for me", "now", "thanks".
- Each command's `phrases` - for each form in step 1: the bare noun, imperatives with `<show>`-style groups,
  questions, wants, and goal phrasings. Every page command needs its bare noun.
- **One owner per phrase.** The compiler stops if two commands claim a phrase - decide by what users most likely
  mean, or leave it out. Watch phrases that differ by a short word ("volume 10" against "volume up 10").
- **No conversation words.** Don't make a command of words people say to others ("okay", "yes", "thanks", "wait",
  "what") unless the site means them.
- **Gaps sparingly.** Use `...` only around a distinctive keyword ("... balance", "... transactions ...") - never
  around common words ("... help ..." fires on "can you help me carry the groceries"). The none cases test this.
- **Slots** with realistic ranges, as the examples have them.

### 4. Validate - and iterate

Compile, then test: text first (instant), then spoken (minutes).

```sh
make commands                                         # compile - fix any error
node test/validate.mjs test/<site>-dev.json --text    # the text matcher on the cases as written
node test/validate.mjs test/<site>-dev.json           # spoken by 8 voices: audio, text, and combined
```

The spoken report has, for each method, how often commands were acted on correctly, wrongly, or not at all, and how
often "none" cases acted; then the failing phrases with what the model **heard**:

- **Heard right, no match** - a gap in the patterns. Generalize: add the form or synonym the phrase shows (a word
  group, a prefix), not the test phrase word for word.
- **Misheard, and the audio missed** - the speech model's limit, often a short word. A longer phrasing helps
  people; there is no pattern fix for "help" heard as "health".
- **A wrong command** - two commands overlap. Give the phrase to one, or drop it.
- **A "none" case acted** - a phrase or gap too loose, or a command phrase that begins an everyday sentence ("can you
  help me ..."). Tighten it, or drop it.

The targets (the validator's pass/fail): combined correct at least 90% (`--min-correct`), none acted at most 1%
(`--max-false`). Iterate until the dev cases pass and the remaining failures are mishearings - then do the coverage
check above. The report's "by threshold" line shows what another minChoice would do.

### 5. Measure on held-out cases, and report

```sh
node test/validate.mjs test/<site>-heldout.json --voices=all --commands=<old commands.json> --commands=commands.json
```

Report the held-out numbers for the old and new match models. Don't tune on held-out failures - if you do, say so:
they are no longer held out.

### 6. Finish

Run `make browser-test` if the site has one (update its expected commands if they changed), and commit the match
model and the dev cases together.
