# CLAUDE.md

Notes for coding agents working in this repository.

## javascript-build

This is a [javascript-build](https://github.com/craigahobbs/javascript-build#readme) project. Read the javascript-build
skill before running tests, lint, or coverage, changing the Makefile, adding or upgrading a dependency, optimizing or
simplifying code, or preparing a release:
[`../javascript-build/SKILL.md`](../javascript-build/SKILL.md) if that file exists, otherwise
[https://raw.githubusercontent.com/craigahobbs/javascript-build/main/SKILL.md](https://raw.githubusercontent.com/craigahobbs/javascript-build/main/SKILL.md).

Local Makefile overrides:

- `GHPAGES_SRC` - `build/app/`
- `USE_JSDOM` - jsdom is a development dependency (the demo's tests)
- `RELEASE_AGE_EXCLUDE` - PicoVox (the maintainer's own)
- `LINT_ARGS` - also `tools/`; not the generated `lib/commands.js`
- `C8_ARGS` - also `tools/`, but not the measurement tools that speak with macOS's voices or drive Chrome
  (`tools/validate.js`, `tools/echo.js`, `tools/browserTest.js`) - they are linted only
- `commit` also depends on `app`; `test`, `cover`, and `doc` depend on `lib/commands.js`
- `build/npm.build` depends on `build/picohear.build`, which deletes `node_modules/picohear` when `../picohear` changes,
  so npm copies it again (`.npmrc`'s `install-links` - a copy, not a link, for static hosts)

Project-specific targets:

- `make commands` - compile `commands.json` to `lib/commands.js` (generated, not in git)
- `make app` - the site, `build/app/`: `index.html`, `style.css`, `responses.json`, `lib/`, and PicoHear and PicoVox in
  `node_modules/<package>/` (where the page imports them)
- `make run`, `make run-https` - serve the repository (for the user, not for a coding agent - each starts a server that
  never returns)
- `make validate`, `make heldout` - the match model with spoken cases (macOS voices; minutes - the held-out run is
  long). Don't read the held-out cases (`test/bank-heldout.json`) when writing patterns.
- `make browser-test` - scripted spoken sessions in headless Chrome (macOS, about 5 minutes)

## Responsible Maintenance

This project follows [Responsible Maintenance](https://craigahobbs.github.io/responsible-maintenance/): 100% unit test
coverage, minimal total dependencies, pedantic static analysis, and no unused code. The javascript-build skill says how
each is carried out here. After a meaningful code change, run its profile-guided optimization loop and then its
simplification loop.

## Code

- `lib/` - the voice commands library (browser ES modules) and the demo (`lib/app.js`, `main(window)` - importing it
  does nothing). PicoVox is imported bare (`picovox`, the page's import map); the worker imports PicoHear from the
  `picohearUrl` option (its path in `node_modules/` by default). The library is also vendored by other sites
  (ollama-chat copies it - `make voice` there): keep it general - commands and dictation (`dictate`) - and keep the demo
  out of it.
- `tools/compileCommands.js` - the command compiler (`make commands`); `tools/validate.js` and the voice-match-model
  skill (`.claude/skills/voice-match-model/`) for match models
- `test/` - `node --test` unit tests; jsdom and fakes stand in for the browser (the microphone, audio, worker, speech,
  and the weather service)
- PicoHear comes from `../picohear` until it is published - its own repository; don't change it from here
