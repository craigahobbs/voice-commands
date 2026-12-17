#!/bin/sh
# Speak the test cases with macOS voices as 16 kHz WAV files: test/audio/<set>-<case>-<voice>.wav
cd "$(dirname "$0")"
mkdir -p audio
VOICES="Samantha|Daniel (English (UK))|Karen|Moira|Aman|Flo (English (US))|Reed (English (US))|Grandpa (English (US))"
python3 -c "
import json
cases = json.load(open('cases.json'))
for name, items in cases.items():
    for ix, item in enumerate(items):
        print(f'{name}\t{ix}\t{item[0]}')
" | while IFS="$(printf '\t')" read -r set ix text; do
    echo "$VOICES" | tr '|' '\n' | while read -r voice; do
        short=$(echo "$voice" | cut -d' ' -f1)
        say -v "$voice" -o "audio/$set-$ix-$short.wav" --data-format=LEI16@16000 "$text"
    done
done
ls audio | wc -l
