// Demo Bank - a fictional bank site with voice commands (no real accounts or money). It says what it does, with PicoVox
// (speech synthesis in the page).
import {VoiceCommands} from './lib/voice.js';
import {Responses} from './lib/responses.js';
import commands from './lib/commands.js';
import responsesModel from './responses.json' with {'type': 'json'};
import {speak} from 'picovox';


const params = new URLSearchParams(location.search);
const voice = new VoiceCommands({
    'commandsUrl': 'lib/commands.js', 'minChoice': Number(params.get('minChoice') ?? 0.6), 'echoCancellation': params.get('echoCancellation') !== 'off'
});
const state = {
    'signedIn': sessionStorage.getItem('signedIn') === 'yes', 'filter': 'all', 'notice': null, 'amount': null, 'payee': null,
    'intro': localStorage.getItem('voiceIntro') !== 'off', 'short': localStorage.getItem('voiceReplies') === 'short', 'weather': null
};

// What the site says (responses.json) - in the styles on now. ?style=id turns a style on, and ?date=2027-01-15 says
// things as they'll be said that day (to preview a campaign).
const responses = new Responses(responsesModel, {'date': params.has('date') ? new Date(`${params.get('date')}T12:00`) : null});
const chosenStyles = () => [...(params.get('style')?.split(',') ?? []), ...(state.short ? ['short'] : [])];
responses.styles = chosenStyles();
const reply = (key, values) => responses.text(key, values);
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
        <div class="card">From <strong>Checking</strong> to <strong>${state.payee ?? '<span class="blank">who?</span>'}</strong>:
            <strong>${state.amount === null ? '<span class="blank">how much?</span>' : money(state.amount)}</strong></div>
        <p>This demo doesn't move money. Say an amount and who to - <em>"transfer 50 dollars to Mom"</em> - and <em>"yes"</em>
            to send it, or <em>"cancel"</em> to leave.</p>
        <p class="buttons"><button id="send-transfer" type="button"${state.amount === null || state.payee === null ? ' disabled' : ''}>Send (demo)</button>
            <button id="cancel-transfer" type="button" class="secondary">Cancel</button></p>`,
    'settings': () => `
        <h1>Settings</h1>
        <p><label><input type="checkbox" checked> Paperless statements</label></p>
        <p><label><input type="checkbox"> Text me about large withdrawals</label></p>
        <p><label><input id="intro-setting" type="checkbox"${state.intro ? ' checked' : ''}> The voice assistant introduces herself when
            voice turns on</label> - or say <em>"turn off the introduction"</em></p>
        <p><label><input id="short-setting" type="checkbox"${state.short ? ' checked' : ''}> Short replies</label> - or say
            <em>"be brief"</em></p>
        <p class="timing">Reply styles on now: ${responses.active().map((id) => responses.style(id).description).join('; ') || 'none'}</p>`,
    'weather': () => `
        <h1>Weather</h1>
        ${state.weather === null ? '<p>Getting the weather...</p>' : `<div class="card">${state.weather.text}</div>`}
        <p class="timing">The weather comes from <a href="https://open-meteo.com/">Open-Meteo</a> and the place name from
            <a href="https://nominatim.org/">Nominatim</a> (data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>
            contributors), with your location rounded to about 10 km. Your speech never leaves your computer.</p>`,
    'help': () => `
        <h1>Voice commands</h1>
        <p>Commands under a page work on that page. You can add "please", "can you", or "for me".</p>
        <dl class="examples">${commands.commands.map((command) => `
            <dt>${command.id}${command.parent === null ? '' : pages[command.parent] ? ` (on ${command.parent})` : ' (to answer a question)'}</dt>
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
    'settings': 'settings', 'help': 'the voice commands', 'signin': 'sign in', 'weather': 'the weather'
};
let goingTo = null;
function go(page) {
    const signInFirst = protectedPages.has(page) && !state.signedIn;
    const hash = signInFirst ? `#/signin?next=${page}` : `#/${page}`;
    goingTo = hash;
    if (location.hash === hash) {
        render();
    } else {
        location.hash = hash;
    }
    return signInFirst ? reply('signInFirst') : reply('going', {'page': pageNames[page]});
}

function signIn() {
    state.signedIn = true;
    sessionStorage.setItem('signedIn', 'yes');
    const {next} = route();
    go(next ?? 'balance');
    return reply('signedIn');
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
    document.getElementById('cancel-transfer')?.addEventListener('click', () => {
        voice.closeQuestion(null);
        actions.cancelTransfer();
    });
    document.getElementById('send-transfer')?.addEventListener('click', () => {
        if (voice.question?.id !== 'yesNo' || !voice.answer('yes')) {
            voice.closeQuestion(null);
            const said = sendTransfer();
            if (said !== null) {
                say(said);
            }
        }
    });
    document.getElementById('intro-setting')?.addEventListener('change', (event) => setIntro(event.target.checked));
    document.getElementById('short-setting')?.addEventListener('change', (event) => setShort(event.target.checked));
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
        return reply('deposits');
    },
    'withdrawals': () => {
        setFilter('withdrawals');
        return reply('withdrawals');
    },
    'allTransactions': () => {
        setFilter('all');
        return reply('allTransactions');
    },
    'transfer': async ({amount, payee}) => {
        // A new transfer with what was said - or, on the transfer page, a change to the one there ("make it 60 dollars")
        const changing = route().page === 'transfer';
        state.amount = amount ?? (changing ? state.amount : null);
        state.payee = payee ?? (changing ? state.payee : null);
        const said = go('transfer');
        if (!state.signedIn) {
            return said;
        }

        // Ask for what's missing - "How much would you like to transfer?", "Who should I send it to?"
        if (state.amount === null) {
            const answer = await ask(reply('howMuch'), 'howMuch');
            if (answer === null) {
                return null;
            }
            state.amount = answer.values.amount;
            render();
        }
        if (state.payee === null) {
            const answer = await ask(reply('toWhom'), 'toWhom');
            if (answer === null) {
                return null;
            }
            state.payee = answer.values.payee;
            render();
        }

        // Confirm it - "Transfer 50 dollars to Mom. Send it?"
        const values = {'amount': state.amount, 'payee': payeeName(state.payee)};
        const answer = await askYesNo(`${reply(state.payee === 'Savings' ? 'transferToSavings' : 'transferTo', values)} ${reply('sendIt')}`);
        if (answer === 'yes') {
            return sendTransfer();
        }
        return answer === 'no' ? reply('transferNotSent') : null;
    },
    'cancelTransfer': () => {
        state.notice = 'Transfer canceled.';
        go('home');
        return reply('cancelTransfer');
    },
    'settings': () => go('settings'),
    'help': async () => {
        const answer = await askYesNo(reply('helpExample', {'example': helpExample()}));
        if (answer === 'yes') {
            return helpReference();
        }
        return answer === 'no' ? reply('okay') : null;
    },
    'helpReference': () => helpReference(),
    'signIn': () => (route().page === 'signin' ? signIn() : go('signin')),
    'signOut': () => {
        state.signedIn = false;
        sessionStorage.removeItem('signedIn');
        state.notice = 'Signed out.';
        go('home');
        return reply('signOut');
    },
    'stopListening': () => {
        say(reply('stopListening')).finally(() => voice.stop());
        return null;
    },
    'weather': async () => {
        state.weather = null;
        go('weather');
        try {
            state.weather = await weatherReport();
        } catch (error) {
            state.weather = {
                'said': reply(error.noLocation ? 'weatherNoLocation' : 'weatherError'),
                'text': `Sorry, I couldn't get the weather: ${error.message}`
            };
        }
        render();
        return state.weather.said;
    },
    'introOff': () => {
        setIntro(false);
        return reply('introOff');
    },
    'introOn': () => {
        setIntro(true);
        return reply('introOn');
    },
    'shortReplies': () => {
        setShort(true);
        return reply('shortReplies');
    },
    'normalReplies': () => {
        setShort(false);
        return reply('normalReplies');
    },
    'greeting': () => reply('greeting', {'timeOfDay': timeOfDay()}),
    'howAreYou': () => reply('howAreYou'),
    'thanks': () => reply('thanks'),
    'compliment': () => reply('compliment'),
    'goodbye': () => reply('goodbye', {'timeOfDay': timeOfDay()}),
    'frustration': () => offerHelp(reply('frustration'))
};


// Stop speaking - you talked over her, and a command or answer acted
function interrupt() {
    if (speaking !== null) {
        log.push({'event': 'interrupted', 'text': speaking});
        speaking = null;
        speech.stop();
    }
}

// Ask a question - say it, listening for the answer as she does: its choice ({id, values}), or null (no answer in time,
// or another command instead)
function ask(text, question) {
    return voice.ask(question, {'after': say(text)});
}

// Ask a yes-or-no question - 'yes', 'no', or null
async function askYesNo(text) {
    return (await ask(text, 'yesNo'))?.id ?? null;
}

// A payee's name, said
const payeeName = (payee) => ({'Savings': 'savings', 'Landlord': 'your landlord'})[payee] ?? payee;

// Send the transfer (a demo - no money moves)
function sendTransfer() {
    if (state.amount === null || state.payee === null) {
        return null;
    }
    const said = reply('transferSent', {'amount': state.amount, 'payee': payeeName(state.payee)});
    state.notice = `Sent ${money(state.amount)} to ${state.payee} - a demo, so no money moved.`;
    go('balance');
    return said;
}

// The help page
function helpReference() {
    go('help');
    return reply('helpReference');
}

// Spoken help's example - this page's commands first, then the site's main ones, a different one each time
const HELP_TOPICS = ['balance', 'transactions', 'transfer', 'weather', 'settings'];
const EXAMPLE_VALUES = {'amount': '50', 'payee': 'Mom'};
let helpCount = 0;
function helpExample() {
    const {page} = route();
    const ids = [...commands.commands.filter((command) => command.parent === page).map((command) => command.id), ...HELP_TOPICS.filter((id) => id !== page)];
    const id = ids[helpCount % ids.length];
    helpCount += 1;
    const command = commands.commands.find((item) => item.id === id);
    return command.examples.at(-1).replace(/<(\w+)>/g, (match, name) => EXAMPLE_VALUES[name]);
}

// Offer help - after frustration, or near misses: the help page, or (declining the near-miss offer) no more offers this
// visit
async function offerHelp(question, {afterNearMisses = false} = {}) {
    const answer = await askYesNo(question);
    if (answer === 'yes') {
        return helpReference();
    } else if (answer === 'no' && afterNearMisses) {
        sessionStorage.setItem('helpOffers', 'off');
        return reply('offerHelpDeclined');
    }
    return answer === 'no' ? reply('okay') : null;
}

// Near misses - utterances that seem meant as commands: close to one, but not close enough (the top choice at least 5%
// likely), or begun like one ("Show me my mortgage" - at least two words, and half of them, begin a command's phrase).
// After three within two minutes, with no command between, she offers help.
const NEAR_MISS = 0.05;
const isNearMiss = (transcript) => topProbability >= NEAR_MISS ||
    (transcript.commandWords >= 2 && transcript.commandWords * 2 >= transcript.words);
let nearMisses = [];
function nearMiss() {
    const now = Date.now();
    nearMisses = [...nearMisses.filter((time) => now - time < 120000), now];
    log.push({'event': 'nearMiss', 'count': nearMisses.length});
    if (nearMisses.length >= 3 && sessionStorage.getItem('helpOffers') !== 'off') {
        nearMisses = [];
        offerHelp(reply('offerHelp'), {'afterNearMisses': true}).then((said) => {
            if (said !== null) {
                say(said);
            }
        });
    }
}


// Morning, afternoon, or evening
function timeOfDay() {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 12) {
        return 'morning';
    }
    return hour >= 12 && hour < 17 ? 'afternoon' : 'evening';
}


// The settings - the introduction, and short replies
function setIntro(intro) {
    state.intro = intro;
    localStorage.setItem('voiceIntro', intro ? 'on' : 'off');
    if (route().page === 'settings') {
        render();
    }
}

function setShort(short) {
    state.short = short;
    localStorage.setItem('voiceReplies', short ? 'short' : 'normal');
    responses.styles = chosenStyles();
    if (route().page === 'settings') {
        render();
    }
}


// The weather where you are, from Open-Meteo, and the place's name, from OpenStreetMap's Nominatim (neither needs a
// key) - your location, rounded to about 10 km
const WEATHER_CODES = {
    '0': 'clear', '1': 'mostly clear', '2': 'partly cloudy', '3': 'cloudy', '45': 'foggy', '48': 'foggy', '51': 'drizzling',
    '53': 'drizzling', '55': 'drizzling', '56': 'freezing drizzle', '57': 'freezing drizzle', '61': 'raining lightly', '63': 'raining',
    '65': 'raining hard', '66': 'freezing rain', '67': 'freezing rain', '71': 'snowing lightly', '73': 'snowing', '75': 'snowing hard',
    '77': 'snowing', '80': 'rain showers', '81': 'rain showers', '82': 'heavy rain showers', '85': 'snow showers', '86': 'snow showers',
    '95': 'thunderstorms', '96': 'thunderstorms with hail', '99': 'thunderstorms with hail'
};
async function weatherReport() {
    const position = await new Promise((resolve, reject) => {
        const noLocation = (error) => reject(Object.assign(new Error(error.message || 'no location'), {'noLocation': true}));
        navigator.geolocation.getCurrentPosition(resolve, noLocation, {'maximumAge': 600000, 'timeout': 15000});
    });
    const fahrenheit = /-(US|LR|MM)$/.test(navigator.language);
    const latitude = position.coords.latitude.toFixed(1);
    const longitude = position.coords.longitude.toFixed(1);
    const place = placeName(latitude, longitude);
    const query = new URLSearchParams({
        latitude, longitude,
        'current': 'temperature_2m,weather_code,wind_speed_10m', 'daily': 'temperature_2m_max,temperature_2m_min,precipitation_probability_max',
        'temperature_unit': fahrenheit ? 'fahrenheit' : 'celsius', 'wind_speed_unit': fahrenheit ? 'mph' : 'kmh', 'timezone': 'auto', 'forecast_days': '1'
    });
    const response = await fetch(`https://api.open-meteo.com/v1/forecast?${query}`);
    if (!response.ok) {
        throw new Error(`the weather service said ${response.status}.`);
    }
    const {current, daily} = await response.json();
    const {city, region} = await place;
    const values = {
        city, 'degrees': Math.round(current.temperature_2m), 'sky': WEATHER_CODES[current.weather_code] ?? 'mixed',
        'high': Math.round(daily.temperature_2m_max[0]), 'low': Math.round(daily.temperature_2m_min[0])
    };
    return {
        // Spoken short - the page shows it all
        'said': reply(city ? 'weather' : 'weatherHere', values),
        'text': `${city ? `<strong>${[city, region].filter(Boolean).join(', ')}</strong>: ` : ''}${values.degrees} degrees and ${values.sky}; ` +
            `high ${values.high}, low ${values.low}, ${daily.precipitation_probability_max[0]} percent chance of rain, ` +
            `wind ${Math.round(current.wind_speed_10m)} ${fahrenheit ? 'mph' : 'km/h'}.`
    };
}


// A location's place name - {city, region}, empty if it can't be found (cached for the session)
async function placeName(latitude, longitude) {
    const key = `place ${latitude},${longitude}`;
    try {
        if (sessionStorage.getItem(key) === null) {
            const query = new URLSearchParams({'format': 'jsonv2', 'lat': latitude, 'lon': longitude, 'zoom': '10', 'accept-language': navigator.language});
            const response = await fetch(`https://nominatim.openstreetmap.org/reverse?${query}`);
            const {address = {}} = await response.json();
            const city = address.city ?? address.town ?? address.village ?? address.municipality ?? address.county;
            sessionStorage.setItem(key, JSON.stringify({city, 'region': address.state ?? address.country}));
        }
        return JSON.parse(sessionStorage.getItem(key));
    } catch {
        return {};
    }
}


// Say something - the site's voice, PicoVox's female voice. You can talk over her (barge-in): a command or an answer
// stops her.
let speechContext = null;
let speech = null;
let speaking = null;
function say(text) {
    document.getElementById('said').textContent = text;
    showCaption({'said': text});
    log.push({'event': 'said', text});
    if (!document.getElementById('speak').checked) {
        return Promise.resolve();
    }
    speech?.stop();
    speechContext ??= new AudioContext({'sampleRate': 24000});
    speech = speak(text, {...responses.speech(), 'context': speechContext});
    voice.speaking(text, speech.finished);
    showAssistant('speaking');
    speaking = text;
    const finished = speech;
    speech.finished.finally(() => {
        if (speech === finished) {
            speaking = null;
            showAssistant(voice.listening ? 'listening' : 'off');
        }
    });
    return speech.finished.catch((error) => log.push({'event': 'error', 'message': `speech: ${error.message}`}));
}


// The voice assistant button - its state: off, loading, listening, hearing (you're talking), or speaking
const assistant = document.getElementById('assistant');
const assistantLabels = {'off': 'Turn on voice', 'loading': 'Starting', 'listening': 'Listening', 'hearing': 'Listening', 'speaking': 'Speaking'};
function showAssistant(state, label = assistantLabels[state]) {
    assistant.dataset.state = state;
    assistant.setAttribute('aria-pressed', String(state !== 'off'));
    document.getElementById('assistant-label').textContent = label;
    if (state !== 'hearing') {
        assistant.style.setProperty('--level', '0');
    }
}

// The captions - what she heard and what she said, shown for a few seconds
const caption = document.getElementById('caption');
let captionTimer = null;
function showCaption({heard, said, quiet = false}) {
    if (heard !== undefined) {
        document.getElementById('caption-heard').textContent = heard;
    }
    if (said !== undefined) {
        const saidElement = document.getElementById('caption-said');
        saidElement.textContent = said;
        saidElement.classList.toggle('quiet', quiet);
    }
    caption.hidden = false;
    caption.classList.remove('fading');
    clearTimeout(captionTimer);
    if (voice.question !== null) {
        return;
    }
    captionTimer = setTimeout(() => {
        caption.classList.add('fading');
        captionTimer = setTimeout(() => {
            caption.hidden = true;
        }, 300);
    }, 7000);
}

// The advanced panel - collapsed unless you opened it (or ?debug)
const layout = document.getElementById('layout');
const advancedToggle = document.getElementById('advanced-toggle');
function showAdvanced(open) {
    layout.classList.toggle('advanced-open', open);
    document.getElementById('advanced').hidden = !open;
    advancedToggle.setAttribute('aria-expanded', String(open));
    advancedToggle.title = open ? 'Hide the voice details' : 'Show the voice details: what was heard, the choices, and the settings';
}
advancedToggle.addEventListener('click', () => {
    const open = !layout.classList.contains('advanced-open');
    localStorage.setItem('voiceAdvanced', open ? 'open' : 'closed');
    showAdvanced(open);
});
showAdvanced(localStorage.getItem('voiceAdvanced') === 'open' || params.has('debug'));

// Barge-in - talking over her - unless turned off (?bargeIn=off, or the checkbox, remembered)
const bargeIn = document.getElementById('barge-in');
bargeIn.checked = (params.get('bargeIn') ?? localStorage.getItem('voiceBargeIn')) !== 'off';
voice.bargeIn = bargeIn.checked;
bargeIn.addEventListener('change', () => {
    voice.bargeIn = bargeIn.checked;
    localStorage.setItem('voiceBargeIn', bargeIn.checked ? 'on' : 'off');
});


// The voice panel
const status = document.getElementById('voice-status');
const threshold = document.getElementById('threshold');
const pct = (value) => `${Math.round(100 * value)}%`;
let speechEnded = 0;

// Turn on voice commands, and introduce the site's voice
async function turnOn() {
    await voice.start();
    if (voice.listening && state.intro) {
        say(reply('intro'));
    } else if (voice.listening) {
        showCaption({'heard': '', 'said': 'Listening - try "show my balance" or "help".', 'quiet': true});
    }
}

assistant.addEventListener('click', () => {
    // Make the speech audio context in the click, so the browser lets it play later
    speechContext ??= new AudioContext({'sampleRate': 24000});
    speechContext.resume();
    if (voice.listening) {
        voice.stop();
    } else {
        turnOn();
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
    showAssistant(detail.state);
    assistant.title = detail.state === 'off' ? 'Talk to Demo Bank - speech is recognized in this page, and no audio leaves your computer'
        : `Turn off voice (${detail.message})`;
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
    showAssistant('loading', detail.total ? `Loading ${pct(detail.loaded / detail.total)}` : 'Loading');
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
    if (assistant.dataset.state === 'hearing') {
        assistant.style.setProperty('--level', Math.max(0, Math.min(1, (detail.level - detail.noise) / 30)).toFixed(2));
    }
    document.getElementById('voice-noise').textContent = `level ${detail.level.toFixed(0)} dB, noise floor ${detail.noise.toFixed(0)} dB${detail.speaking ? ', hearing speech' : ''}`;
});
voice.addEventListener('speech', () => {
    document.getElementById('heard').textContent = 'Listening…';
    if (assistant.dataset.state === 'listening') {
        showAssistant('hearing');
    }
});
voice.addEventListener('choices', ({detail}) => {
    speechEnded = performance.now();
    const top = detail.choices[0];
    const acted = top && top.probability >= voice.minChoice;
    topProbability = top?.probability ?? 0;
    if (assistant.dataset.state === 'hearing') {
        showAssistant('listening');
    }
    if (acted) {
        showCaption({'heard': '…', 'said': ''});
    }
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
let topProbability = 0;
voice.addEventListener('choice', ({detail}) => {
    log.push({'event': 'choice', 'id': detail.id, 'values': detail.values, 'source': detail.source});
    interrupt();
    nearMisses = [];
    if (detail.source === 'text') {
        const item = document.getElementById('history').firstElementChild;
        if (item) {
            item.textContent = `${detail.id} (matched the words "${detail.text}")`;
        }
    }
    Promise.resolve(actions[detail.id](detail.values)).then((said) => {
        if (said !== null) {
            say(said);
        }
    });
});
voice.addEventListener('transcript', ({detail}) => {
    document.getElementById('heard').textContent = `"${detail.text}"`;
    if (voice.acted || (detail.match !== null && !detail.filler)) {
        showCaption({'heard': `"${detail.text}"`});
    } else if (detail.echo !== null) {
        // She heard herself - not worth a caption
    } else {
        showCaption({'heard': `"${detail.text}"`, 'said': 'Not a command - say "help" to see what you can say.', 'quiet': true});
        if (!detail.filler && voice.question === null && isNearMiss(detail)) {
            nearMiss();
        }
    }
    const item = document.getElementById('history').firstElementChild;
    if (item) {
        item.textContent += ` - "${detail.text}"${detail.filler ? ' (a filler sound - no action)' : ''}${detail.echo === null ? '' : ` (her own words: "${detail.echo}")`}`;
    }
    log.push({'event': 'transcript', 'text': detail.text, 'echo': detail.echo, 'ms': detail.ms, 'afterChoices': performance.now() - speechEnded});
});
voice.addEventListener('question', ({detail}) => {
    log.push({'event': 'question', ...detail});
    document.getElementById('caption-answers').hidden = !detail.open;
    showCaption({});
});
voice.addEventListener('answer', ({detail}) => {
    log.push({'event': 'answer', 'id': detail.id, 'values': detail.values, 'source': detail.source});
    interrupt();
    nearMisses = [];
});
for (const button of document.querySelectorAll('[data-answer]')) {
    button.addEventListener('click', () => voice.answer(button.dataset.answer));
}
voice.addEventListener('error', ({detail}) => {
    status.textContent = `Error: ${detail.message}`;
    showCaption({'heard': '', 'said': detail.message, 'quiet': true});
    log.push({'event': 'error', ...detail});
});

globalThis.addEventListener('hashchange', () => {
    if (location.hash !== goingTo) {
        voice.closeQuestion(null);
    }
    goingTo = null;
    render();
});
render();
if (params.has('autostart')) {
    turnOn();
}
