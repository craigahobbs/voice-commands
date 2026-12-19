# Make a 48 kHz "microphone" WAV for the browser test: silence, then utterances separated by GAP seconds of silence (4.5 by default - time
# for the site's spoken reply). An utterance can give its own gap after it: "Yes.@1.5" (to talk over her reply).
# usage: python3 tools/makeSession.py <out.wav> <voice> <lead seconds> <utterance>...
import os, subprocess, sys, tempfile, wave

out, voice, lead, *utterances = sys.argv[1:]
rate = 48000
frames = b'\0\0' * int(float(lead) * rate)
with tempfile.TemporaryDirectory() as tmp:
    for ix, text in enumerate(utterances):
        path = os.path.join(tmp, f'{ix}.wav')
        text, _, gap = text.partition('@')
        subprocess.run(['say', '-v', voice, '-o', path, f'--data-format=LEI16@{rate}', text], check=True)
        with wave.open(path) as speech:
            frames += speech.readframes(speech.getnframes()) + b"\0\0" * int(float(gap or os.environ.get("GAP", "4.5")) * rate)
with wave.open(out, 'wb') as session:
    session.setnchannels(1)
    session.setsampwidth(2)
    session.setframerate(rate)
    session.writeframes(frames + b'\0\0' * rate)
print(f'{out}: {len(frames) / 2 / rate:.1f} s')
