# Licensed under the MIT License
# https://github.com/craigahobbs/voice-commands/blob/main/LICENSE


# Download javascript-build
JAVASCRIPT_BUILD_DIR ?= ../javascript-build
define WGET
ifeq '$$(wildcard $(notdir $(1)))' ''
$$(info Downloading $(notdir $(1)))
$$(shell [ -f $(JAVASCRIPT_BUILD_DIR)/$(notdir $(1)) ] && cp $(JAVASCRIPT_BUILD_DIR)/$(notdir $(1)) . || $(call WGET_CMD, $(1)))
endif
endef
WGET_CMD = if command -v wget >/dev/null 2>&1; then wget -q -c $(1); else curl -f -Os $(1); fi
$(eval $(call WGET, https://craigahobbs.github.io/javascript-build/Makefile.base))
$(eval $(call WGET, https://craigahobbs.github.io/javascript-build/jsdoc.json))


# The published site (make gh-pages) - the app (make app)
GHPAGES_SRC := build/app/


# Include javascript-build
USE_JSDOM := 1
include Makefile.base


# The maintainer's own packages are exempt from the minimum release age
RELEASE_AGE_EXCLUDE := picovox


# The demo and the development tools are linted too, and the demo's generated commands module (demo/commands.js) isn't.
# They're covered, too - but not the measurement tools, which speak with macOS's voices (validate.js, echo.js) or drive
# Chrome (browserTest.js).
LINT_ARGS := $(LINT_ARGS) demo/ tools/ --ignore-pattern 'demo/commands.js'
C8_ARGS := $(C8_ARGS) --src demo/ --src tools/ --exclude='**/tools/validate.js' --exclude='**/tools/echo.js' \
	--exclude='**/tools/browserTest.js' --exclude='**/demo/commands.js'


clean:
	rm -rf Makefile.base jsdoc.json demo/commands.js


help:
	@echo '            [app|browser-test|commands|heldout|run|run-https|validate]'


# The tests import the demo's compiled commands
_test _cover _doc: demo/commands.js


# PicoHear - the hearing, from ../picohear until it's published: copied, not linked (.npmrc's install-links - a static
# host may not follow links), and copied again when it changes (npm keeps a copy of the same version)
build/npm.build: build/picohear.build

build/picohear.build: $(wildcard ../picohear/package.json ../picohear/lib/*.js ../picohear/lib/models/*)
	rm -rf node_modules/picohear
	mkdir -p $(dir $@)
	touch $@


# Compile the demo's commands.json to demo/commands.js - the commands' regular expressions, and the phrase model (each
# word's pronunciation, from PicoVox)
.PHONY: commands
commands: demo/commands.js

demo/commands.js: demo/commands.json tools/compileCommands.js | build/npm.build
	$(NODE_SHELL) node tools/compileCommands.js demo/commands.json $@


# The demo site, build/app/ - as the repository has it: the demo (demo/, with its compiled commands), the library
# (lib/), and PicoHear and PicoVox (node_modules/<package>/), where the demo's import map has them; and a page that
# opens the demo
.PHONY: app
commit: app
app: demo/commands.js
	rm -rf build/app/
	mkdir -p build/app/node_modules/picohear build/app/node_modules/picovox
	cp LICENSE build/app/
	cp -R demo lib build/app/
	printf '<!DOCTYPE html>\n<meta http-equiv="refresh" content="0; url=demo/">\n<title>Demo Bank</title>\n' > build/app/index.html
	cp -R node_modules/picohear/lib node_modules/picohear/package.json node_modules/picohear/LICENSE \
		build/app/node_modules/picohear/
	cp -R node_modules/picovox/lib node_modules/picovox/package.json node_modules/picovox/LICENSE \
		build/app/node_modules/picovox/


# Serve the demo at http://localhost:8000/demo/, and to the network (BIND - 127.0.0.1 for this computer only). The microphone
# needs https or localhost, though: on another device, the page loads but can't listen.
PORT ?= 8000
BIND ?= 0.0.0.0

.PHONY: run
run: demo/commands.js
	@echo 'Open http://localhost:$(PORT)/demo/'
	python3 -m http.server $(PORT) --bind $(BIND)


# Serve the demo over HTTPS, for the microphone on other devices - a self-signed certificate for this computer's network
# address (HOST; accept the warning once on each device)
HTTPS_PORT ?= 8443
HOST ?= $(shell ipconfig getifaddr en0 2>/dev/null || hostname)

.PHONY: run-https
run-https: demo/commands.js build/https/$(HOST).pem
	@echo 'Open https://$(HOST):$(HTTPS_PORT)/demo/ - accept the certificate warning once on each device'
	python3 tools/serveHttps.py $(HTTPS_PORT) $(BIND) build/https/$(HOST).pem build/https/$(HOST).key

build/https/$(HOST).pem:
	mkdir -p build/https
	openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj '/CN=voice-commands demo' \
		-addext 'subjectAltName=$(if $(shell echo '$(HOST)' | grep -E '^[0-9.]+$$'),IP,DNS):$(HOST),DNS:localhost' \
		-keyout build/https/$(HOST).key -out $@ 2>/dev/null


# Validate the match model with the dev cases, spoken by 8 macOS voices; measure it on the held-out cases, spoken by 28
.PHONY: validate
validate: demo/commands.js
	node tools/validate.js test/bank-dev.json

.PHONY: heldout
heldout: demo/commands.js
	node tools/validate.js test/bank-heldout.json --voices=all --failures=0 --min-correct=0 --max-false=1


# Scripted sessions in headless Chrome (macOS) - the main session, then one that talks over her (barge-in - echo
# cancellation off, as with headphones: headless Chrome's garbles speech that overlaps hers)
.PHONY: browser-test
browser-test: demo/commands.js build/session/session.wav build/session/barge.wav
	python3 -m http.server $(PORT) --bind 127.0.0.1 > /dev/null 2>&1 & SERVER=$$!; sleep 1; \
	node tools/browserTest.js "http://127.0.0.1:$(PORT)/demo/index.html?autostart" $(CURDIR)/build/session/session.wav 200 \
		--expect=balance,signIn,transactions,deposits,-,transfer:amount=75:payee=Mom,cancelTransfer,transfer,help,amountAnswer:amount=20,payeeAnswer:payee=Dad,yes,help,signOut && \
	node tools/browserTest.js "http://127.0.0.1:$(PORT)/demo/index.html?autostart&echoCancellation=off" $(CURDIR)/build/session/barge.wav 60 \
		--expect=balance,signIn,transfer,amountAnswer:amount=50,payeeAnswer:payee=Mom,yes; \
	STATUS=$$?; kill $$SERVER; exit $$STATUS

build/session/session.wav: tools/makeSession.py Makefile
	mkdir -p build/session
	GAP=7 python3 tools/makeSession.py $@ Samantha 9 "Show me my account balance." "Sign in." "Show my transactions." \
		"Show only deposits." "I wonder what's for dinner." "Transfer 75 dollars to Mom." "Never mind." \
		"Transfer money." "What can I say?" "Twenty dollars." "To my dad." "Yes." "What can I do here?@11" "Log me out."

build/session/barge.wav: tools/makeSession.py Makefile
	mkdir -p build/session
	python3 tools/makeSession.py $@ Samantha 9 "Show my balance.@5" "Sign in.@1.2" "Transfer money.@1.5" "Fifty dollars.@1.5" \
		"My mom.@1.5" "Yes.@4"
