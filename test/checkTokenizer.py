# Compare the JavaScript tokenizer's output (JSON lines from test/checkTokenizer.mjs, on stdin) with Hugging Face's
# usage: node test/checkTokenizer.mjs <commands.json> <tokenizer.json> | python3 test/checkTokenizer.py <tokenizer.json>
import json
import sys

from tokenizers import Tokenizer

tokenizer = Tokenizer.from_file(sys.argv[1])
count = mismatches = 0
for line in sys.stdin:
    text, ids = json.loads(line)
    count += 1
    expected = tokenizer.encode(text, add_special_tokens=False).ids
    if ids != expected:
        mismatches += 1
        print(f'MISMATCH {text!r}: {ids} != {expected}')
print(f'{count - mismatches} of {count} tokenizations match Hugging Face')
sys.exit(1 if mismatches else 0)
