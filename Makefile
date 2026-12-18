# Voice commands for static web sites - see README.md

DOWNLOAD := build/download
PORT ?= 8000

# The address make run serves on - all of the computer's, so other devices on the network can load the demo (127.0.0.1
# for this computer only). The microphone needs https or localhost, though: on another device, the page loads but can't
# listen.
BIND ?= 0.0.0.0

# make run-https - the demo over HTTPS, for the microphone on other devices: a self-signed certificate for this
# computer's network address (HOST)
HTTPS_PORT ?= 8443
HOST ?= $(shell ipconfig getifaddr en0 2>/dev/null || hostname)
PYTHON ?= python3


.PHONY: help
help:
	@echo 'usage: make [model] [commands] [run] [test] [validate] [heldout] [browser-test] [reference-check] [clean]'
	@echo '  model            - download Moonshine streaming tiny and build the int8 model files'
	@echo '  commands         - compile commands.json to lib/commands.js'
	@echo '  run              - serve the demo at http://localhost:$(PORT), and to the network (PORT=..., BIND=...)'
	@echo '  run-https        - serve the demo at https://$(HOST):$(HTTPS_PORT), for the microphone on other devices'
	@echo '                     (a self-signed certificate - accept the warning once on each device)'
	@echo '  test             - run the unit tests (the responses, and the demo responses check)'
	@echo '  validate         - validate the match model with the dev cases, spoken by 8 macOS voices'
	@echo '  heldout          - measure the match model on the held-out cases, spoken by 28 macOS voices'
	@echo '  browser-test     - run a scripted session in headless Chrome (macOS)'
	@echo '  reference-check  - check the JavaScript model and tokenizer against PyTorch and Hugging Face'
	@echo '                     (PYTHON with torch, transformers, numpy, soundfile, pyarrow, and tokenizers)'


.PHONY: model
model: model/moonshine-tiny-int8.safetensors

model/moonshine-tiny-int8.safetensors: build/buildModel.mjs
	node build/buildModel.mjs

model/moonshine-tiny.json $(DOWNLOAD)/tokenizer.json: model/moonshine-tiny-int8.safetensors


.PHONY: commands
commands: lib/commands.js

lib/commands.js: commands.json build/compileCommands.mjs $(DOWNLOAD)/tokenizer.json
	node build/compileCommands.mjs commands.json $(DOWNLOAD)/tokenizer.json $@


.PHONY: run
run: model commands node_modules
	python3 -m http.server $(PORT) --bind $(BIND)

.PHONY: run-https
run-https: model commands node_modules build/https/$(HOST).pem
	@echo 'Open https://$(HOST):$(HTTPS_PORT)/ - accept the certificate warning once on each device'
	python3 build/serveHttps.py $(HTTPS_PORT) $(BIND) build/https/$(HOST).pem build/https/$(HOST).key

build/https/$(HOST).pem:
	mkdir -p build/https
	openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj '/CN=voice-commands demo' \
		-addext 'subjectAltName=$(if $(shell echo '$(HOST)' | grep -E '^[0-9.]+$$'),IP,DNS):$(HOST),DNS:localhost' \
		-keyout build/https/$(HOST).key -out $@ 2>/dev/null


# PicoVox - the demo's speech
node_modules: package.json
	npm install --no-audit --no-fund
	touch $@


.PHONY: test
test: node_modules
	node --test test/testResponses.mjs test/testEcho.mjs


.PHONY: validate
validate: model commands
	node test/validate.mjs test/bank-dev.json


.PHONY: heldout
heldout: model commands
	node test/validate.mjs test/bank-heldout.json --voices=all --failures=0 --min-correct=0 --max-false=1


# The main session, then one that talks over her (barge-in - echo cancellation off, as with headphones: headless Chrome's
# garbles speech that overlaps hers)
.PHONY: browser-test
browser-test: model commands test/session/session.wav test/session/barge.wav
	python3 -m http.server $(PORT) --bind 127.0.0.1 > /dev/null 2>&1 & SERVER=$$!; sleep 1; \
	node test/browserTest.mjs "http://127.0.0.1:$(PORT)/index.html?autostart" $(CURDIR)/test/session/session.wav 200 \
		--expect=balance,signIn,transactions,deposits,-,transfer:amount=75:payee=Mom,cancelTransfer,transfer,amountAnswer:amount=20,payeeAnswer:payee=Dad,yes,help,no,signOut && \
	node test/browserTest.mjs "http://127.0.0.1:$(PORT)/index.html?autostart&echoCancellation=off" $(CURDIR)/test/session/barge.wav 60 \
		--expect=balance,signIn,transfer,amountAnswer:amount=50,payeeAnswer:payee=Mom,yes; \
	STATUS=$$?; kill $$SERVER; exit $$STATUS

test/session/session.wav: test/makeSession.py Makefile
	mkdir -p test/session
	GAP=7 python3 test/makeSession.py $@ Samantha 6 "Show me my account balance." "Sign in." "Show my transactions." \
		"Show only deposits." "I wonder what's for dinner." "Transfer 75 dollars to Mom." "Never mind." \
		"Transfer money." "Twenty dollars." "To my dad." "Yes." "Help." "No thanks." "Log me out."

test/session/barge.wav: test/makeSession.py Makefile
	mkdir -p test/session
	python3 test/makeSession.py $@ Samantha 9 "Show my balance.@5" "Sign in.@1.2" "Transfer money.@1.5" "Fifty dollars.@1.5" \
		"My mom.@1.5" "Yes.@4"


.PHONY: reference-check
reference-check: model test/reference/reference.json
	node test/checkModel.mjs test/reference
	node test/checkTokenizer.mjs commands.json $(DOWNLOAD)/tokenizer.json | $(PYTHON) test/checkTokenizer.py $(DOWNLOAD)/tokenizer.json

test/reference/reference.json: test/reference.py
	mkdir -p test/reference
	curl -sSfL -o test/reference/librispeech.parquet \
		https://huggingface.co/datasets/hf-internal-testing/librispeech_asr_dummy/resolve/main/clean/validation-00000-of-00001.parquet
	$(PYTHON) test/reference.py $(DOWNLOAD) test/reference/librispeech.parquet test/reference


.PHONY: clean
clean:
	rm -rf $(DOWNLOAD) model lib/commands.js node_modules test/session test/reference test/cache
