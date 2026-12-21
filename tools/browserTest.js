// Licensed under the MIT License
// https://github.com/craigahobbs/voice-commands/blob/main/LICENSE

// Run the demo page in headless Chrome with a WAV file as the microphone, and print the page's voice log. With
// --expect, it fails unless the utterances' results are the expected command IDs, in order ("-" for no action, and
// ":name=value" for each slot value).
// usage: node tools/browserTest.js <page URL> <microphone.wav> <seconds> [--expect=balance,signIn,-,transfer:amount=75,...]
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {Buffer} from 'node:buffer';
import {join} from 'node:path';
import process from 'node:process';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';

const [url, wav, seconds] = process.argv.slice(2);
const expect = process.argv.find((arg) => arg.startsWith('--expect='))?.slice(9).split(',') ?? null;
const results = [];
let transcripts = 0;
const profile = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'chrome-'));
const port = 9300 + Math.floor(Math.random() * 600);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1280,900',
    '--no-default-browser-check', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}${process.env.NOLOOP ?? '%noloop'}`, '--autoplay-policy=no-user-gesture-required',
    '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox',
    // make run-https's self-signed certificate
    ...(url.startsWith('https:') ? ['--ignore-certificate-errors'] : []),
    'about:blank'
], {'stdio': 'ignore'});
const sleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
try {
    let target = null;
    for (let tries = 0; target === null && tries < 50; tries++) {
        await sleep(200);
        try {
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            target = list.find((item) => item.type === 'page') ?? null;
        } catch {
            // Chrome is starting
        }
    }
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve) => {
        socket.addEventListener('open', resolve);
    });
    let id = 0;
    const pending = new Map();
    socket.addEventListener('message', ({data}) => {
        const message = JSON.parse(data);
        if (message.id && pending.has(message.id)) {
            pending.get(message.id)(message.result);
            pending.delete(message.id);
        } else if (message.method === 'Runtime.exceptionThrown') {
            console.log('EXCEPTION', JSON.stringify(message.params.exceptionDetails).slice(0, 500));
        } else if (message.method === 'Runtime.consoleAPICalled') {
            console.log('CONSOLE', message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
        }
    });
    const send = (method, params = {}) => new Promise((resolve) => {
        pending.set(++id, resolve);
        socket.send(JSON.stringify({id, method, params}));
    });
    await send('Runtime.enable');
    await send('Page.enable');

    // GEOLOCATION="latitude,longitude" - grant the page that location
    if (process.env.GEOLOCATION) {
        const [latitude, longitude] = process.env.GEOLOCATION.split(',').map(Number);
        await send('Browser.grantPermissions', {'origin': new URL(url).origin, 'permissions': ['geolocation']});
        await send('Emulation.setGeolocationOverride', {latitude, longitude, 'accuracy': 100});
    }
    await send('Page.navigate', {url});
    const start = Date.now();
    let printed = 0;
    while (Date.now() - start < Number(seconds) * 1000) {
        await sleep(500);
        const result = await send('Runtime.evaluate', {'expression': 'JSON.stringify(globalThis.voiceLog ?? [])', 'returnByValue': true});
        const log = JSON.parse(result?.result?.value ?? '[]');
        for (const entry of log.slice(printed)) {
            console.log(`${((Date.now() - start) / 1000).toFixed(1).padStart(5)} s ${JSON.stringify(entry)}`);
            if (entry.event === 'transcript') {
                results.push('-');
                transcripts++;
            } else if (entry.event === 'choice' || entry.event === 'answer') {
                const values = Object.entries(entry.values ?? {}).map(([name, value]) => `:${name}=${value}`);
                results[results.length - 1] = entry.id + values.join('');
            }
        }
        if (expect !== null && transcripts >= expect.length) {
            break;
        }
        printed = log.length;
    }
    if (process.env.SCREENSHOT) {
        const shot = await send('Page.captureScreenshot', {'format': 'png'});
        writeFileSync(process.env.SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }
    if (process.env.EVAL) {
        const result = await send('Runtime.evaluate', {'expression': process.env.EVAL, 'returnByValue': true, 'awaitPromise': true});
        console.log('EVAL', JSON.stringify(result?.result?.value ?? result));
    }
    socket.close();
    if (expect !== null) {
        const passed = results.join() === expect.join();
        const expected = passed ? '' : ` (expected ${expect.join(', ')})`;
        console.log(`${passed ? 'PASS' : 'FAIL'}: ${results.join(', ') || 'no utterances'}${expected}`);
        process.exitCode = passed ? 0 : 1;
    }
} finally {
    chrome.kill();
    await sleep(500);
    rmSync(profile, {'recursive': true, 'force': true});
}
