// Builds tools/ui-test.html: popup.html + a chrome.* mock injected before popup.js
// so the UI can be opened in a plain browser (playwright) for visual checks.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');

const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const messages = JSON.parse(fs.readFileSync(path.join(root, '_locales', 'ru', 'messages.json'), 'utf8'));

const store = {
    proxy_current: JSON.stringify({ip: '185.199.108.153', port: '8080', user: '', pass: ''}),
    proxy_list: JSON.stringify([
        {ip: '185.199.108.153', port: '8080', user: '', pass: '', commentBefore: 'основной', commentAfter: ''},
        {ip: '51.15.3.20', port: '3128', user: 'u1', pass: 'p1', commentBefore: '', commentAfter: 'fast'},
        {ip: '10.0.0.5', port: '1080', user: '', pass: '', commentBefore: '', commentAfter: ''},
    ]),
    rules_mode: 'black',
    rules_black: 'youtube.com\n*.ytimg.com\nhttp://192.168.0.183:8000/\nhttps://www.tbank.ru/',
    rules_white: 'steamcommunity.com',
    reload_current_tab: true,
    reload_other_tabs: false,
    remove_cookies: false,
    remove_cache: true,
    domain_store: {
        'www.youtube.com': ['googlevideo.com', 'i.ytimg.com', 'yt3.ggpht.com', 'accounts.google.com'],
    },
};

const mock = `<script>
const MESSAGES = ${JSON.stringify(messages)};
const STORE = ${JSON.stringify(store)};

window.chrome = {
    i18n: {
        getMessage: (key, subs) => {
            let m = (MESSAGES[key] && MESSAGES[key].message) || '';
            if (subs) subs.forEach((v, i) => { m = m.split('$' + (i + 1)).join(v); });
            return m;
        },
    },
    storage: {
        local: {
            get: async keys => {
                const out = {};
                (Array.isArray(keys) ? keys : [keys]).forEach(k => { if (k in STORE) out[k] = STORE[k]; });
                return out;
            },
            set: async obj => { Object.assign(STORE, obj); },
        },
    },
    runtime: {
        sendMessage: async m => {
            switch (m.action) {
                case 'count_rules': return {count: m.data.split(/\\r?\\n/).filter(l => l.trim() && !l.trim().startsWith('#')).length};
                case 'checks_begin': return {session: 1};
                case 'check_one': return {alive: Math.random() > .3, ms: 40 + Math.round(Math.random() * 300), code: 200};
                case 'checks_end': return {status: 'ok'};
                case 'check_current': return {alive: true, ms: 142, code: 204};
                case 'set_proxy': STORE.proxy_current = JSON.stringify(m.data); return {status: 'ok'};
                case 'disable_proxy': STORE.proxy_current = ''; return {status: 'ok'};
                case 'save_proxylist': return {status: 'ok', saved: 3};
                default: return {status: 'ok'};
            }
        },
    },
    tabs: {
        query: async () => [{url: 'https://www.youtube.com/watch?v=x'}],
    },
};
</scr` + `ipt>`;

fs.writeFileSync(
    path.join(__dirname, 'ui-test.html'),
    html
        .replace('href="assets/css/popup.css"', 'href="../assets/css/popup.css"')
        .replace('<script src="assets/js/popup.js"></script>', () => mock + '\n<script src="../assets/js/popup.js"></script>'),
);
console.log('tools/ui-test.html written');
