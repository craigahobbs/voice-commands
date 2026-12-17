# Voice commands for static web sites - see README.md

DOWNLOAD := build/download
PORT ?= 8000
PYTHON ?= python3


.PHONY: help
help:
	@echo 'usage: make [model] [commands] [run] [eval] [browser-test] [reference-check] [clean]'
	@echo '  model            - download Moonshine streaming tiny and build the int8 model files'
	@echo '  commands         - compile commands.json to lib/commands.js'
	@echo '  run              - serve the demo at http://localhost:$(PORT) (PORT=...)'
	@echo '  eval             - score the spoken test cases (macOS voices)'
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
	python3 -m http.server $(PORT) --bind 127.0.0.1


# PicoVox - the demo's speech
node_modules: package.json
	npm install --no-audit --no-fund
	touch $@


.PHONY: eval
eval: model commands test/audio/.done
	node test/evalChooser.mjs --boost=100

test/audio/.done: test/cases.json test/makeAudio.sh
	rm -rf test/audio
	test/makeAudio.sh
	touch $@


.PHONY: browser-test
browser-test: model commands test/session/session.wav
	python3 -m http.server $(PORT) --bind 127.0.0.1 > /dev/null 2>&1 & SERVER=$$!; sleep 1; \
	node test/browserTest.mjs "http://127.0.0.1:$(PORT)/index.html?autostart" $(CURDIR)/test/session/session.wav 120 \
		--expect=balance,signIn,transactions,deposits,-,transfer,cancelTransfer,signOut; \
	STATUS=$$?; kill $$SERVER; exit $$STATUS

test/session/session.wav: test/makeSession.py
	mkdir -p test/session
	python3 test/makeSession.py $@ Samantha 6 "Show me my account balance." "Sign in." "Show my transactions." \
		"Show only deposits." "What's the weather like today?" "Transfer money." "Never mind." "Log me out."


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
	rm -rf $(DOWNLOAD) model lib/commands.js node_modules test/audio test/session test/reference test/cache
