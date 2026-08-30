// Builds tools/ui-test.html: popup.html + a chrome.* mock injected before popup.js
// so the UI can be opened in a plain browser (playwright) for visual checks.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');

const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const messages = JSON.parse(fs.readFileSync(path.join(root, '_locales', 'ru', 'messages.json'), 'utf8'));

const store = {
    profiles: {
        p_main: {
            name: 'rus bypass',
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
            proxy_local: false,
        },
        p_alt: {
            name: 'ai only',
            proxy_current: '',
            proxy_list: '[]',
            rules_mode: 'white',
            rules_black: '',
            rules_white: 'chatgpt.com\nclaude.ai',
            reload_current_tab: false,
            reload_other_tabs: false,
            remove_cookies: false,
            remove_cache: false,
            proxy_local: true,
        },
    },
    active_profile: 'p_main',
    proxy_current: JSON.stringify({ip: '185.199.108.153', port: '8080', user: '', pass: ''}),
    domain_store: {
        'www.youtube.com': ['googlevideo.com', 'i.ytimg.com', 'yt3.ggpht.com', 'accounts.google.com'],
    },
};

const mock = `<script>
const MESSAGES = ${JSON.stringify(messages)};
const STORE = ${JSON.stringify(store)};

const active = () => STORE.profiles[STORE.active_profile];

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
                case 'set_proxy':
                    STORE.proxy_current = JSON.stringify(m.data);
                    active().proxy_current = STORE.proxy_current;
                    return {status: 'ok'};
                case 'disable_proxy':
                    STORE.proxy_current = '';
                    active().proxy_current = '';
                    return {status: 'ok'};
                case 'save_proxylist':
                    active().proxy_list = JSON.stringify(m.data.split('\\n').filter(Boolean).map(l => ({ip: l.split(':')[0], port: l.split(':')[1] || '80', user: '', pass: '', commentBefore: '', commentAfter: ''})));
                    return {status: 'ok', saved: 3};
                case 'profile_create': {
                    const id = 'p_' + Math.random().toString(36).slice(2, 8);
                    STORE.profiles[id] = {name: m.name || 'profile', proxy_current: '', proxy_list: '[]', rules_mode: 'black', rules_black: '', rules_white: '', reload_current_tab: false, reload_other_tabs: false, remove_cookies: false, remove_cache: false, proxy_local: false};
                    STORE.active_profile = id;
                    STORE.proxy_current = '';
                    return {status: 'ok', id};
                }
                case 'profile_rename':
                    if (!STORE.profiles[m.id]) return {status: 'err'};
                    STORE.profiles[m.id].name = m.name;
                    return {status: 'ok'};
                case 'profile_delete': {
                    delete STORE.profiles[m.id];
                    if (STORE.active_profile === m.id) STORE.active_profile = Object.keys(STORE.profiles)[0];
                    return {status: 'ok', active: STORE.active_profile};
                }
                case 'profile_switch': {
                    if (!STORE.profiles[m.id]) return {status: 'err'};
                    STORE.active_profile = m.id;
                    STORE.proxy_current = STORE.profiles[m.id].proxy_current || '';
                    return {status: 'ok'};
                }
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
        .replace('<script src="assets/js/popup.js"></script>', () => mock + `\n<script src="../assets/js/popup.js?v=${Date.now()}"></script>`),
);
console.log('tools/ui-test.html written');
