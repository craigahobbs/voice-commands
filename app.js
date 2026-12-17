// Demo Bank - a fictional bank site with voice commands (no real accounts or money). It says what it does, with PicoVox
// (speech synthesis in the page).
import {VoiceCommands} from './lib/voice.js';
import commands from './lib/commands.js';
import {speak} from 'picovox';


const params = new URLSearchParams(location.search);
const voice = new VoiceCommands({'commandsUrl': 'lib/commands.js', 'minChoice': Number(params.get('minChoice') ?? 0.6)});
const state = {'signedIn': sessionStorage.getItem('signedIn') === 'yes', 'filter': 'all', 'notice': null, 'amount': 100};
const log = [];
globalThis.voiceLog = log;


// Pages
const protectedPages = new Set(['balance', 'transactions', 'transfer']);
const transactions = [
    ['Dec 16', 'Payroll deposit', 2850.00], ['Dec 15', 'Corner Grocery', -86.42], ['Dec 14', 'Coffee shop', -6.75],
    ['Dec 12', 'Electric utility', -112.30], ['Dec 11', 'Transfer from savings', 500.00], ['Dec 10', 'Bookstore', -24.99],
    ['Dec 8', 'Refund - online order', 31.50], ['Dec 1', 'Rent', -1650.00]
];
const money = (value) => value.toLocaleString('en-US', {'style': 'currency', 'currency': 'USD'});

const pages = {
    'home': () => `
        <h1>Welcome to Demo Bank</h1>
        <p>This is a demo site for voice commands - there are no real accounts or money. Turn on voice and try
            <em>"show me my account balance"</em> or <em>"show my transactions"</em>.</p>
        <p>Speech is recognized by a speech model running in this page, in plain JavaScript. No audio leaves your computer.</p>`,
    'signin': () => `
        <h1>Sign in</h1>
        <p>Demo Bank has no real accounts - signing in just shows the demo pages.</p>
        <p><button id="signin" type="button">Sign in (demo)</button></p>
        <p>Or say <em>"sign in"</em>.</p>`,
    'balance': () => `
        <h1>Account balance</h1>
        <div class="card"><div>Checking</div><div class="value">${money(2431.18)}</div></div>
        <div class="card"><div>Savings</div><div class="value">${money(10250.00)}</div></div>`,
    'transactions': () => {
        const rows = transactions.filter(([, , amount]) => state.filter === 'all' || (state.filter === 'deposits' ? amount > 0 : amount < 0));
        const filter = (id, label) => `<button type="button" data-filter="${id}" aria-pressed="${state.filter === id}">${label}</button>`;
        return `
            <h1>Transactions</h1>
            <div class="filters">${filter('all', 'All')}${filter('deposits', 'Deposits')}${filter('withdrawals', 'Withdrawals')}</div>
            <table class="data"><tr><th>Date</th><th>Description</th><th>Amount</th></tr>
            ${rows.map(([date, text, amount]) => `<tr><td>${date}</td><td>${text}</td><td class="amount">${money(amount)}</td></tr>`).join('')}
            </table>
            <p>Try <em>"show only deposits"</em>, <em>"show my spending"</em>, or <em>"show everything"</em>.</p>`;
    },
    'transfer': () => `
        <h1>Transfer money</h1>
        <div class="card">From <strong>Checking</strong> to <strong>Savings</strong>: <strong>${money(state.amount)}</strong></div>
        <p>This demo doesn't move money. Say an amount - <em>"transfer 50 dollars"</em> - or <em>"cancel"</em> to leave.</p>
        <p><button id="cancel-transfer" type="button" class="secondary">Cancel</button></p>`,
    'settings': () => `
        <h1>Settings</h1>
        <p><label><input type="checkbox" checked> Paperless statements</label></p>
        <p><label><input type="checkbox"> Text me about large withdrawals</label></p>`,
    'help': () => `
        <h1>Voice commands</h1>
        <p>Commands under a page work on that page. You can add "please", "can you", or "for me".</p>
        <dl class="examples">${commands.commands.map((command) => `
            <dt>${command.id}${command.parent ? ` (on ${command.parent})` : ''}</dt>
            <dd>${command.examples.map((example) => `"${example}"`).join(', ')}</dd>`).join('')}
        </dl>`
};


// Routing
function route() {
    const [page = 'home', query = ''] = location.hash.replace(/^#\/?/, '').split('?');
    return {'page': pages[page] ? page : 'home', 'next': new URLSearchParams(query).get('next')};
}

// Go to a page (sign in first for a protected page) - returns what to say
const pageNames = {
    'home': 'the home page', 'balance': 'your account balance', 'transactions': 'your transactions', 'transfer': 'the transfer page',
    'settings': 'settings', 'help': 'the voice commands', 'signin': 'sign in'
};
function go(page) {
    const signInFirst = protectedPages.has(page) && !state.signedIn;
    const hash = signInFirst ? `#/signin?next=${page}` : `#/${page}`;
    if (location.hash === hash) {
        render();
    } else {
        location.hash = hash;
    }
    return signInFirst ? 'Please sign in first.' : `Going to ${pageNames[page]}.`;
}

function signIn() {
    state.signedIn = true;
    sessionStorage.setItem('signedIn', 'yes');
    const {next} = route();
    go(next ?? 'balance');
    return "You're signed in.";
}

function render() {
    const {page} = route();
    if (protectedPages.has(page) && !state.signedIn) {
        go(page);
        return;
    }
    document.getElementById('page').innerHTML = (state.notice ? `<p class="notice">${state.notice}</p>` : '') + pages[page]();
    state.notice = null;
    document.getElementById('account').textContent = state.signedIn ? 'Signed in (demo)' : 'Not signed in';
    document.getElementById('signin')?.addEventListener('click', () => signIn());
    document.getElementById('cancel-transfer')?.addEventListener('click', () => actions.cancelTransfer());
    for (const button of document.querySelectorAll('[data-filter]')) {
        button.addEventListener('click', () => setFilter(button.dataset.filter));
    }

    // The voice context is the page - and the commands you can say here
    voice.setContext(page);
    const active = commands.commands.filter((command) => command.parent === null || command.parent === page);
    document.getElementById('say').innerHTML = active.map((command) => `<li>"${command.examples[0]}"</li>`).join('');
    log.push({'event': 'page', page});
}

function setFilter(filter) {
    state.filter = filter;
    render();
}


// What each command does - each returns what to say
const actions = {
    'home': () => go('home'),
    'balance': () => go('balance'),
    'transactions': () => go('transactions'),
    'deposits': () => {
        setFilter('deposits');
        return 'Showing only deposits.';
    },
    'withdrawals': () => {
        setFilter('withdrawals');
        return 'Showing only withdrawals.';
    },
    'allTransactions': () => {
        setFilter('all');
        return 'Showing all transactions.';
    },
    'transfer': ({amount}) => {
        if (amount !== undefined) {
            state.amount = amount;
        }
        const said = go('transfer');
        return state.signedIn && amount !== undefined ? `Transfer ${amount} dollars to savings.` : said;
    },
    'cancelTransfer': () => {
        state.notice = 'Transfer canceled.';
        go('home');
        return 'Transfer canceled.';
    },
    'settings': () => go('settings'),
    'help': () => {
        go('help');
        return 'Here is what you can say.';
    },
    'signIn': () => (route().page === 'signin' ? signIn() : go('signin')),
    'signOut': () => {
        state.signedIn = false;
        sessionStorage.removeItem('signedIn');
        state.notice = 'Signed out.';
        go('home');
        return 'Signed out. Goodbye!';
    },
    'stopListening': () => {
        say('Turning off voice commands.').finally(() => voice.stop());
        return null;
    }
};


// Say something - the site's voice, PicoVox's female voice - while the voice commands ignore the microphone. Keep it
// short: the next command waits until it's said.
let speechContext = null;
let speech = null;
function say(text) {
    document.getElementById('said').textContent = text;
    log.push({'event': 'said', text});
    if (!document.getElementById('speak').checked) {
        return Promise.resolve();
    }
    speech?.stop();
    speechContext ??= new AudioContext({'sampleRate': 24000});
    speech = speak(text, {'voice': 'female', 'context': speechContext});
    voice.hold(speech.finished);
    return speech.finished.catch((error) => log.push({'event': 'error', 'message': `speech: ${error.message}`}));
}


// The voice panel
const toggle = document.getElementById('voice-toggle');
const status = document.getElementById('voice-status');
const threshold = document.getElementById('threshold');
const pct = (value) => `${Math.round(100 * value)}%`;
let speechEnded = 0;

toggle.addEventListener('click', () => {
    // Make the speech audio context in the click, so the browser lets it play later
    speechContext ??= new AudioContext({'sampleRate': 24000});
    speechContext.resume();
    if (voice.listening) {
        voice.stop();
    } else {
        voice.start();
    }
});
threshold.addEventListener('input', () => {
    voice.minChoice = Number(threshold.value);
    document.getElementById('threshold-value').textContent = pct(voice.minChoice);
});
threshold.value = voice.minChoice;
document.getElementById('threshold-value').textContent = pct(voice.minChoice);

voice.addEventListener('state', ({detail}) => {
    status.textContent = detail.message;
    toggle.textContent = detail.state === 'off' ? 'Turn on voice' : 'Turn off voice';
    log.push({'event': 'state', ...detail});
    if (detail.state === 'listening') {
        showMicrophones(detail.deviceId);
    }
});

// The microphone choice - shown once the page has microphone permission (the browser's names come with it)
const microphoneChoice = document.getElementById('microphone-choice');
const microphoneSelect = document.getElementById('microphone');
async function showMicrophones(deviceId) {
    const microphones = await VoiceCommands.microphones();
    microphoneSelect.replaceChildren(...microphones.map((microphone) => new Option(microphone.label || 'Microphone', microphone.deviceId)));
    microphoneSelect.value = deviceId;
    microphoneChoice.hidden = microphones.length === 0;
}
microphoneSelect.addEventListener('change', () => {
    voice.deviceId = microphoneSelect.value;
    voice.stop();
    voice.start();
});
voice.addEventListener('progress', ({detail}) => {
    status.textContent = `Loading the speech model: ${(detail.loaded / 1e6).toFixed(0)}${detail.total ? ` of ${(detail.total / 1e6).toFixed(0)}` : ''} MB`;
});
let levels = 0;
if (params.has('debug')) {
    globalThis.voice = voice;
}
voice.addEventListener('level', ({detail}) => {
    if (params.has('debug') && levels++ % 20 === 0) {
        log.push({'event': 'level', 'level': Math.round(detail.level), 'speaking': detail.speaking, 'audio': voice.audio?.context.state, 'rate': voice.audio?.context.sampleRate});
    }
    const level = document.getElementById('voice-level');
    level.style.width = `${Math.max(0, Math.min(100, (detail.level + 70) * 1.6))}%`;
    level.classList.toggle('speaking', detail.speaking);
    document.getElementById('voice-noise').textContent = `level ${detail.level.toFixed(0)} dB, noise floor ${detail.noise.toFixed(0)} dB${detail.speaking ? ', hearing speech' : ''}`;
});
voice.addEventListener('speech', () => {
    document.getElementById('heard').textContent = 'Listening…';
});
voice.addEventListener('choices', ({detail}) => {
    speechEnded = performance.now();
    const top = detail.choices[0];
    const acted = top && top.probability >= voice.minChoice;
    const rows = [...detail.choices.slice(0, 5), {'id': 'none', 'probability': detail.none}];
    document.getElementById('choices').innerHTML = rows.map((row, ix) => `
        <tr class="${acted && ix === 0 ? 'acted' : ''}"><td>${row.id}</td>
        <td class="bar"><div class="fill" style="width: ${pct(row.probability)}"></div></td><td class="pct">${pct(row.probability)}</td></tr>`).join('');
    document.getElementById('timing').textContent =
        `${detail.seconds.toFixed(1)} s of speech; choices ${detail.ms.toFixed(0)} ms after it ended (${detail.rows} decoder steps)`;
    document.getElementById('heard').textContent = '…';
    const item = document.createElement('li');
    item.textContent = acted ? `${top.id} (${pct(top.probability)})` : `no action (${top ? `${top.id} ${pct(top.probability)}` : 'none'})`;
    document.getElementById('history').prepend(item);
    log.push({'event': 'choices', 'top': top?.id, 'probability': top?.probability, 'none': detail.none, 'ms': detail.ms, 'rows': detail.rows, 'seconds': detail.seconds, acted});
});
voice.addEventListener('choice', ({detail}) => {
    log.push({'event': 'choice', 'id': detail.id, 'values': detail.values, 'source': detail.source});
    if (detail.source === 'text') {
        const item = document.getElementById('history').firstElementChild;
        if (item) {
            item.textContent = `${detail.id} (matched the words "${detail.text}")`;
        }
    }
    const said = actions[detail.id](detail.values);
    if (said !== null) {
        say(said);
    }
});
voice.addEventListener('transcript', ({detail}) => {
    document.getElementById('heard').textContent = `"${detail.text}"`;
    const item = document.getElementById('history').firstElementChild;
    if (item) {
        item.textContent += ` - "${detail.text}"`;
    }
    log.push({'event': 'transcript', 'text': detail.text, 'ms': detail.ms, 'afterChoices': performance.now() - speechEnded});
});
voice.addEventListener('error', ({detail}) => {
    status.textContent = `Error: ${detail.message}`;
    log.push({'event': 'error', ...detail});
});

globalThis.addEventListener('hashchange', render);
render();
if (params.has('autostart')) {
    voice.start();
}
