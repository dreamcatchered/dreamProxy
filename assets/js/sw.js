/* dreamProxy — service worker
   Proxy switching + routing modes (all / black / white) + profiles + liveness checks + domain collector */

// everything a profile owns; connection state (top-level proxy_current) mirrors the active one
const PROFILE_DEFAULTS = {
    name: 'profile 1',
    proxy_current: '',
    proxy_last: '',     // survives a disconnect, so power-on returns to the same proxy
    proxy_list: '[]',
    rules_mode: 'all',  // all = plain proxy for everything · black / white = domain lists
    rules_black: '',
    rules_white: '',
    reload_current_tab: false,
    reload_other_tabs: false,
    remove_cookies: false,
    remove_cache: false,
    proxy_local: false,
};

const RULE_KEYS = ['rules_black', 'rules_white', 'rules_mode', 'proxy_local'];

const CHECK_TIMEOUT = 5000;
const TEST_URL = 'https://www.gstatic.com/generate_204';

let proxyEnabled = false;
let proxyAuth = null;
let _restored = false;
let checkSession = 0; // invalidates stale check-restore when proxy changes mid-check


const readJSON = str => {
    if (!str) return '';
    try {
        return JSON.parse(str);
    } catch {
        return '';
    }
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

const newProfileId = () => 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);


/* ------------------------------------------------------------------ */
/* Profiles                                                            */
/* ------------------------------------------------------------------ */

// first run / legacy flat keys -> single profile (old exclude_urls migrates to rules_black)
async function ensureProfiles() {
    let {profiles, active_profile} = await chrome.storage.local.get(['profiles', 'active_profile']);
    if (profiles && active_profile && profiles[active_profile]) return;

    const legacy = await chrome.storage.local.get(Object.keys(PROFILE_DEFAULTS));
    const prof = {...PROFILE_DEFAULTS, ...legacy};
    if (legacy.exclude_urls && !legacy.rules_black) prof.rules_black = legacy.exclude_urls;
    if (!prof.name) prof.name = 'profile 1';
    delete prof.exclude_urls;

    await chrome.storage.local.set({profiles: {p_main: prof}, active_profile: 'p_main'});
}

async function getActiveProfile() {
    const {profiles, active_profile} = await chrome.storage.local.get(['profiles', 'active_profile']);
    if (profiles && profiles[active_profile]) return profiles[active_profile];
    return {...PROFILE_DEFAULTS};
}

async function updateProfile(patch) {
    const {profiles, active_profile} = await chrome.storage.local.get(['profiles', 'active_profile']);
    if (!profiles || !profiles[active_profile]) return;
    profiles[active_profile] = {...profiles[active_profile], ...patch};
    await chrome.storage.local.set({profiles});
}


/* ------------------------------------------------------------------ */
/* Rules: any form of domain / IP / URL / wildcard -> shExpMatch globs */
/* ------------------------------------------------------------------ */

// bare domain covers its subdomains when it is a root (<= 2 labels), IPs stay exact
function hostPatterns(host) {
    const pats = [host];
    const labels = host.split('.').filter(Boolean);
    const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
    if (!isIp && labels.length <= 2) pats.push('*.' + host);
    return pats;
}

function expandRule(line) {
    let s = String(line || '').trim().toLowerCase();

    // comments: full-line "# group header" and inline "host # note" (url fragments are never matched anyway)
    const hash = s.indexOf('#');
    if (hash !== -1) s = s.slice(0, hash).trim();
    if (!s) return [];

    // leading-dot TLD form: ".ua" == "*.ua"
    s = s.replace(/^\.+/, '');
    if (!s) return [];

    // user-supplied wildcard — used verbatim
    if (s.includes('*')) return [s];

    // full URL: scheme://host[:port][/path]
    if (s.includes('://')) {
        try {
            const u = new URL(s);
            const host = u.hostname;
            const port = u.port;
            const path = (u.pathname + u.search).replace(/^\/+|\/+$/g, '');
            const hasPort = !!port && port !== '80' && port !== '443';

            if (hasPort || path) {
                const base = u.href.replace(/\/+$/, '');
                const pats = [base, base + '/*'];
                if (!path) pats.push(...hostPatterns(host)); // port-only URL still covers bare host
                return pats;
            }
            return hostPatterns(host);
        } catch { /* not a valid URL — try host parse below */ }
    }

    s = s.replace(/^\/+|\/+$/g, '');

    // host[:port] (also [ipv6][:port])
    const m = s.match(/^\[([0-9a-f:]+)\](?::(\d+))?$|^([a-z0-9._-]+)(?::(\d+))?$/);
    if (m) {
        const host = m[1] || m[3];
        const port = m[2] || m[4];
        if (port) return [`*://${host}:${port}/*`, ...hostPatterns(host)];
        return hostPatterns(host);
    }

    return [s];
}

function buildPatterns(raw) {
    const out = [];
    const seen = new Set();
    for (const line of String(raw || '').split(/\r?\n/)) {
        for (const p of expandRule(line)) {
            if (!seen.has(p)) {
                seen.add(p);
                out.push(p);
            }
        }
    }
    return out;
}

function countRules(raw) {
    return String(raw || '').split(/\r?\n/).reduce((n, l) => n + (expandRule(l).length ? 1 : 0), 0);
}


/* ------------------------------------------------------------------ */
/* Proxy config: PAC with black/white rules, fixed_servers fast path   */
/* ------------------------------------------------------------------ */

/* localhost / private subnets go DIRECT unless the user opts into proxying them */
const LOCAL_CHECK = `  if (!PL) {
    var p = host.split('.');
    if (host === 'localhost' || host === '::1' || host === '[::1]' || p[0] === '127' || p[0] === '10' ||
        (p[0] === '192' && p[1] === '168') || (p[0] === '172' && p[1] >= 16 && p[1] <= 31) ||
        host.length > 6 && host.lastIndexOf('.local') === host.length - 6) return 'DIRECT';
  }`;

function buildConfig(proxyHost, proxyPort, mode, patterns, proxyLocal) {
    const proxyStr = `PROXY ${proxyHost}:${proxyPort}`;

    // 'all' mode / blacklist with no rules, local addresses proxied too = plain proxy, no PAC overhead
    if (mode !== 'white' && !patterns.length && proxyLocal) {
        return {
            mode: 'fixed_servers',
            rules: {singleProxy: {host: proxyHost, port: proxyPort}},
        };
    }

    // host-only globs are cheap to test, url globs only when needed
    const hostPats = patterns.filter(p => !p.includes('://'));
    const urlPats = patterns.filter(p => p.includes('://'));
    const match = mode === 'white' ? proxyStr : 'DIRECT';
    const fallback = mode === 'white' ? 'DIRECT' : proxyStr;

    const pac = `function FindProxyForURL(url, host) {
  var PL = ${proxyLocal ? 'true' : 'false'};
${LOCAL_CHECK}
  var i, h = ${JSON.stringify(hostPats)}, u = ${JSON.stringify(urlPats)};
  for (i = 0; i < h.length; i++) { if (shExpMatch(host, h[i])) return ${JSON.stringify(match)}; }
  for (i = 0; i < u.length; i++) { if (shExpMatch(url, u[i])) return ${JSON.stringify(match)}; }
  return ${JSON.stringify(fallback)};
}`;
    return {mode: 'pac_script', pacScript: {data: pac}};
}

async function applyProxy({ip, port, user = '', pass = ''}, withSideFx = true) {
    checkSession++; // any manual change cancels pending check-restore

    const prof = await getActiveProfile();
    const patterns = prof.rules_mode === 'all'
        ? []
        : buildPatterns(prof.rules_mode === 'white' ? prof.rules_white : prof.rules_black);

    await chrome.proxy.settings.set({
        value: buildConfig(ip, Number(port), prof.rules_mode, patterns, !!prof.proxy_local),
        scope: 'regular',
    });

    proxyEnabled = true;
    proxyAuth = user && pass ? {user, pass} : null;
    const cur = JSON.stringify({ip, port, user, pass});
    await chrome.storage.local.set({proxy_current: cur});
    await updateProfile({proxy_current: cur, proxy_last: cur}); // remember per profile
    updateBadge();

    if (withSideFx) runSideEffects();
}

async function disableProxy() {
    checkSession++;
    try {
        await chrome.proxy.settings.clear({scope: 'regular'});
    } catch { /* not controlled by us */ }
    proxyEnabled = false;
    proxyAuth = null;
    await chrome.storage.local.set({proxy_current: ''});
    await updateProfile({proxy_current: ''});
    updateBadge();
    runSideEffects();
}

function updateBadge() {
    chrome.action.setBadgeText({text: proxyEnabled ? 'ON' : ''});
    chrome.action.setBadgeBackgroundColor({color: '#000000'});
    chrome.action.setBadgeTextColor({color: '#ffffff'});
}


/* ------------------------------------------------------------------ */
/* Side effects on switch (reload tabs / wipe cookies / wipe cache)    */
/* ------------------------------------------------------------------ */

async function runSideEffects() {
    const prof = await getActiveProfile();

    if (prof.reload_current_tab || prof.reload_other_tabs) {
        const wins = await chrome.windows.getAll({populate: true});
        for (const w of wins) {
            for (const t of w.tabs) {
                if (prof.reload_current_tab && t.active) chrome.tabs.reload(t.id, {bypassCache: true});
                if (prof.reload_other_tabs && !t.active) chrome.tabs.reload(t.id, {bypassCache: true});
            }
        }
    }

    if (prof.remove_cookies) await chrome.browsingData.removeCookies({});
    if (prof.remove_cache) await chrome.browsingData.removeCache({});
}


/* ------------------------------------------------------------------ */
/* Proxy list parsing                                                  */
/*                                                                     */
/* Per line:  host:port · user:pass@host:port · host:port:user:pass   */
/*            host:port user pass · scheme://host:port · # comment    */
/* A "# caption" line above an entry captions it; blank line detaches. */
/* A flag emoji, an uppercase ISO code or a country name inside a      */
/* comment becomes the entry's `cc` and is stripped from the note.     */
/* ------------------------------------------------------------------ */

const ISO_CODES = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
const ISO_SET = new Set(ISO_CODES);

const FLAG_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const PROTO_RE = /^(?:https?|socks5?|socks4a?):\/\//i;
const HOST_RE = /^(?:\[[0-9a-f:]{2,}\]|[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/i;

// flag emoji -> ISO code (U+1F1E6 is 'A')
function ccOfFlag(flag) {
    return String.fromCodePoint(
        ...[...flag].map(c => c.codePointAt(0) - 0x1F1E5 + 64),
    ).toUpperCase();
}

// country name -> ISO code, built once out of ICU (offline, follows the UI locale)
let _names = null;

function countryNames() {
    if (_names) return _names;
    _names = new Map();
    for (const loc of [chrome.i18n?.getUILanguage?.(), 'en']) {
        if (!loc) continue;
        let dn;
        try {
            dn = new Intl.DisplayNames([loc], {type: 'region'});
        } catch {
            continue;
        }
        for (const cc of ISO_CODES) {
            let name = '';
            try {
                name = dn.of(cc);
            } catch { /* not a region name */ }
            if (!name || _names.has(name.toLowerCase())) continue;
            _names.set(name.toLowerCase(), cc);
        }
    }
    return _names;
}

const tidy = s => s.replace(/\s{2,}/g, ' ').trim();

function countryFromComment(text) {
    const s = String(text || '').trim();
    if (!s) return {cc: '', note: ''};

    const emoji = s.match(FLAG_RE);
    if (emoji) return {cc: ccOfFlag(emoji[0]), note: tidy(s.replace(emoji[0], ' '))};

    const words = s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

    // bare uppercase ISO code: "# NL", "# NL fast" — lowercase words are left alone
    const ci = words.findIndex(w => /^[A-Z]{2}$/.test(w) && ISO_SET.has(w));
    if (ci !== -1) return {cc: words[ci], note: tidy(words.filter((_, i) => i !== ci).join(' '))};

    // country name, longest match first: "# United States"
    const names = countryNames();
    for (let n = Math.min(3, words.length); n >= 1; n--) {
        for (let i = 0; i + n <= words.length; i++) {
            const slice = words.slice(i, i + n);
            if (slice.join('').length < 4) continue;
            const cc = names.get(slice.join(' ').toLowerCase());
            if (cc) return {cc, note: tidy([...words.slice(0, i), ...words.slice(i + n)].join(' '))};
        }
    }

    return {cc: '', note: s};
}

// one entry -> {ip, port, user, pass} or null when the line is not a proxy
function parseProxyBody(body) {
    let s = String(body).trim().replace(PROTO_RE, '').replace(/[;,]+$/, '').trim();
    if (!s) return null;

    let user = '', pass = '';

    const at = s.lastIndexOf('@');
    if (at !== -1) {
        const auth = s.slice(0, at);
        s = s.slice(at + 1).trim();
        const cut = auth.indexOf(':');
        user = cut === -1 ? auth : auth.slice(0, cut);
        pass = cut === -1 ? '' : auth.slice(cut + 1);
    } else {
        const sp = s.split(/\s+/);
        if (sp.length === 3) {           // host:port user pass
            [s, user, pass] = sp;
        } else {
            const c = s.split(':');      // host:port:user:pass
            if (c.length === 4 && /^\d{1,5}$/.test(c[1])) [s, user, pass] = [c[0] + ':' + c[1], c[2], c[3]];
        }
    }

    let host = s, port = '';
    if (s.startsWith('[')) {           // bracketed IPv6
        const end = s.indexOf(']');
        if (end === -1) return null;
        host = s.slice(0, end + 1);
        port = s.slice(end + 1);
        if (port[0] !== ':') return null;
        port = port.slice(1);
    } else {
        const i = s.lastIndexOf(':');
        if (i === -1) return null;
        host = s.slice(0, i);
        port = s.slice(i + 1);
    }

    const num = Number(port);
    if (!HOST_RE.test(host) || !/^\d{1,5}$/.test(port) || num < 1 || num > 65535) return null;
    if ((!!user) !== (!!pass)) return null;
    if (/[\s#@:/?]/.test(user) || /[\s#@:/?]/.test(pass)) return null;

    return {ip: host, port: String(num), user, pass};
}

function parseProxyList(raw) {
    const list = [];
    const skipped = [];
    const seen = new Set();
    let caption = '';
    let dupes = 0;

    for (const rawLine of String(raw || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            caption = '';
            continue;
        }
        if (line.startsWith('#') || line.startsWith(';')) {
            caption = line.replace(/^[#;]+/, '').trim();
            continue;
        }

        const hash = line.indexOf('#');
        const body = hash === -1 ? line : line.slice(0, hash);
        const inline = hash === -1 ? '' : line.slice(hash + 1);

        const p = parseProxyBody(body);
        if (!p) {
            skipped.push(line);
            caption = '';
            continue;
        }

        const key = `${p.ip}:${p.port}:${p.user}:${p.pass}`;
        if (seen.has(key)) {
            dupes++;
            caption = '';
            continue;
        }
        seen.add(key);

        const head = countryFromComment(caption);
        const tail = countryFromComment(inline);
        list.push({...p, cc: head.cc || tail.cc, commentBefore: head.note, commentAfter: tail.note});
        caption = '';
    }

    return {list, skipped, dupes};
}


/* ------------------------------------------------------------------ */
/* Country lookup (explicit, one click — never on import)               */
/* ------------------------------------------------------------------ */

const GEO_TIMEOUT = 6000;

// hostnames and RFC1918/loopback ranges have no country to look up
const canGeolocate = host => /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    && !/^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);

async function lookupCountry(ip) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), GEO_TIMEOUT);
    try {
        const res = await fetch(`https://api.country.is/${encodeURIComponent(ip)}`, {
            signal: ctrl.signal,
            cache: 'no-store',
        });
        if (!res.ok) return '';
        const cc = String((await res.json()).country || '').toUpperCase();
        return ISO_SET.has(cc) ? cc : '';
    } catch {
        return '';
    } finally {
        clearTimeout(timer);
    }
}

async function resolveCountries() {
    const prof = await getActiveProfile();
    const parsed = readJSON(prof.proxy_list);
    const list = Array.isArray(parsed) ? parsed : [];

    const {geo_cache = {}} = await chrome.storage.local.get('geo_cache');
    const queue = [...new Set(
        list.filter(p => p && p.ip && !p.cc && !geo_cache[p.ip] && canGeolocate(p.ip)).map(p => p.ip),
    )];

    await Promise.all(Array.from({length: Math.min(4, queue.length)}, async () => {
        while (queue.length) {
            const ip = queue.shift();
            const cc = await lookupCountry(ip);
            if (cc) geo_cache[ip] = cc;
        }
    }));

    const out = list.map(p => (p && p.ip && !p.cc && geo_cache[p.ip]) ? {...p, cc: geo_cache[p.ip]} : p);
    await chrome.storage.local.set({geo_cache});
    await updateProfile({proxy_list: JSON.stringify(out)});

    return {
        status: 'ok',
        total: out.length,
        list: out,
        known: out.filter(p => p && p.cc).length,
        looked: list.filter(p => p && p.ip && !p.cc && canGeolocate(p.ip)).length,
    };
}


/* ------------------------------------------------------------------ */
/* Liveness checks                                                     */
/* ------------------------------------------------------------------ */

// direct connect to the proxy port: any HTTP answer (even 407) means alive
async function checkOne(ip, port) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT);
    const t0 = Date.now();
    try {
        const res = await fetch(`http://${ip}:${port}/`, {signal: ctrl.signal, cache: 'no-store'});
        return {alive: true, ms: Date.now() - t0, code: res.status};
    } catch (e) {
        const timeout = e && e.name === 'AbortError';
        return {alive: false, ms: Date.now() - t0, code: timeout ? 'timeout' : 'refused'};
    } finally {
        clearTimeout(timer);
    }
}

async function beginChecks() {
    const session = ++checkSession;
    if (!proxyEnabled) return {session, cleared: false};
    try {
        await chrome.proxy.settings.clear({scope: 'regular'}); // check over a direct network
        await sleep(200); // let the new setting propagate
    } catch { /* not ours to clear */ }
    return {session, cleared: true};
}

async function endChecks(session) {
    if (session !== checkSession) return; // superseded by a manual switch
    if (!proxyEnabled) return;

    const {proxy_current = ''} = await chrome.storage.local.get('proxy_current');
    const p = readJSON(proxy_current);
    if (p && p.ip && p.port) await applyProxy(p, false);
}

// end-to-end: request through the *currently applied* proxy
async function checkCurrent() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT);
    const t0 = Date.now();
    try {
        const res = await fetch(TEST_URL, {signal: ctrl.signal, cache: 'no-store'});
        return {alive: res.status === 204 || res.ok, ms: Date.now() - t0, code: res.status};
    } catch (e) {
        const timeout = e && e.name === 'AbortError';
        return {alive: false, ms: Date.now() - t0, code: timeout ? 'timeout' : 'refused'};
    } finally {
        clearTimeout(timer);
    }
}


/* ------------------------------------------------------------------ */
/* Domain collector (domainer logic): third-party hosts per site       */
/* ------------------------------------------------------------------ */

const NOISE_REGEX = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com|google-analytics\.com|googletagmanager\.com|mc\.yandex\.ru|adnxs\.com|doubleclick\.net|googlesyndication\.com|cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|analytics\.|pixel\.|bat\.bing\.com|connect\.facebook\.net|platform\.twitter\.com|static\.cloudflareinsights\.com)$/i;

function getRootDomain(hostname) {
    const parts = hostname.split('.');
    if (parts.length <= 2) return hostname;
    return parts.slice(-2).join('.');
}

function isPrivateHost(hostname) {
    return (
        !hostname ||
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(hostname) ||
        hostname.endsWith('.local')
    );
}

const domainsCache = new Map(); // mainHost -> Set(third-party hosts)
const tabHosts = new Map();     // tabId -> mainHost
let domainsSaveTimer = null;

chrome.storage.local.get(['domain_store']).then(({domain_store}) => {
    for (const host in (domain_store || {})) {
        domainsCache.set(host, new Set(domain_store[host]));
    }
});

function saveDomains() {
    if (domainsSaveTimer) return;
    domainsSaveTimer = setTimeout(() => {
        domainsSaveTimer = null;
        const store = {};
        for (const [host, set] of domainsCache.entries()) store[host] = Array.from(set);
        chrome.storage.local.set({domain_store: store});
    }, 500);
}

chrome.webRequest.onBeforeRequest.addListener(details => {
    if (details.type === 'main_frame') {
        try {
            const host = new URL(details.url).hostname;
            if (host && details.tabId >= 0) {
                tabHosts.set(details.tabId, host);
                if (!domainsCache.has(host)) {
                    domainsCache.set(host, new Set());
                    saveDomains();
                }
            }
        } catch { /* invalid url */ }
        return;
    }

    const parentUrl = details.initiator || details.documentUrl;
    if (!parentUrl || parentUrl.startsWith('chrome-extension://')) return;

    try {
        const parentHost = new URL(parentUrl).hostname;
        if (!parentHost || isPrivateHost(parentHost)) return;
        const parentRoot = getRootDomain(parentHost);

        const targetHost = new URL(details.url).hostname;
        if (!targetHost || isPrivateHost(targetHost)) return;

        if (targetHost === parentHost || getRootDomain(targetHost) === parentRoot) return; // first-party
        if (NOISE_REGEX.test(targetHost)) return;                                         // analytics noise

        let set = domainsCache.get(parentHost);
        if (!set) {
            set = new Set();
            domainsCache.set(parentHost, set);
        }
        if (!set.has(targetHost)) {
            set.add(targetHost);
            saveDomains();
        }
    } catch { /* invalid url */ }
}, {urls: ['<all_urls>']});

chrome.tabs.onRemoved.addListener(tabId => tabHosts.delete(tabId));


/* ------------------------------------------------------------------ */
/* Auth + restore + messaging                                          */
/* ------------------------------------------------------------------ */

chrome.webRequest.onAuthRequired.addListener(details => {
    if (details.isProxy && proxyAuth) {
        return {authCredentials: {username: proxyAuth.user, password: proxyAuth.pass}};
    }
}, {urls: ['<all_urls>']}, ['blocking']);


async function restoreProxy() {
    if (_restored) return;
    _restored = true;

    await ensureProfiles();

    const {proxy_current = ''} = await chrome.storage.local.get('proxy_current');
    const p = readJSON(proxy_current);
    if (p && p.ip && p.port) {
        await applyProxy(p, false);
    } else {
        proxyEnabled = false;
        proxyAuth = null;
        updateBadge();
    }
}

chrome.runtime.onStartup.addListener(restoreProxy);
chrome.runtime.onInstalled.addListener(restoreProxy);
restoreProxy();


async function reapplyRulesIfEnabled() {
    if (!proxyEnabled) return;
    const {proxy_current = ''} = await chrome.storage.local.get('proxy_current');
    const p = readJSON(proxy_current);
    if (p && p.ip && p.port) await applyProxy(p, false);
}

chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local' || !changes.profiles) return;

    // only the active profile's rule config forces a re-apply (proxy_current writes must not loop)
    const {active_profile} = await chrome.storage.local.get('active_profile');
    const oldProf = (changes.profiles.oldValue || {})[active_profile] || {};
    const newProf = (changes.profiles.newValue || {})[active_profile] || {};
    if (RULE_KEYS.some(k => oldProf[k] !== newProf[k])) reapplyRulesIfEnabled();
});


chrome.runtime.onMessage.addListener((req, _sender, sendResponse) => {
    switch (req.action) {
        case 'set_proxy': {
            applyProxy(req.data).then(() => sendResponse({status: 'ok'}));
            return true;
        }

        case 'disable_proxy': {
            disableProxy().then(() => sendResponse({status: 'ok'}));
            return true;
        }

        case 'save_proxylist': {
            (async () => {
                const {list, skipped, dupes} = parseProxyList(req.data);
                // countries resolved earlier survive a hand edit that drops the flag
                const {geo_cache = {}} = await chrome.storage.local.get('geo_cache');
                list.forEach(p => {
                    if (!p.cc && geo_cache[p.ip]) p.cc = geo_cache[p.ip];
                });
                await updateProfile({proxy_list: JSON.stringify(list)});
                sendResponse({status: 'ok', saved: list.length, list, skipped, dupes});
            })();
            return true;
        }

        case 'move_proxy': {
            (async () => {
                const prof = await getActiveProfile();
                const parsed = readJSON(prof.proxy_list);
                const list = Array.isArray(parsed) ? parsed : [];
                const {from, to} = req;
                if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) {
                    return sendResponse({status: 'err'});
                }
                const [row] = list.splice(from, 1);
                list.splice(to, 0, row);
                await updateProfile({proxy_list: JSON.stringify(list)});
                sendResponse({status: 'ok', list});
            })();
            return true;
        }

        case 'geo_resolve': {
            resolveCountries().then(sendResponse, () => sendResponse({status: 'err'}));
            return true;
        }

        case 'count_rules': {
            sendResponse({count: countRules(req.data)});
            return true;
        }

        case 'profile_create': {
            (async () => {
                const {profiles = {}} = await chrome.storage.local.get('profiles');
                const id = newProfileId();
                profiles[id] = {
                    ...PROFILE_DEFAULTS,
                    name: (req.name || '').trim() || `profile ${Object.keys(profiles).length + 1}`,
                };
                await chrome.storage.local.set({profiles, active_profile: id});
                if (proxyEnabled) await disableProxy(); // fresh profile: no proxy saved yet
                sendResponse({status: 'ok', id});
            })();
            return true;
        }

        case 'profile_rename': {
            (async () => {
                const {profiles = {}} = await chrome.storage.local.get('profiles');
                if (!profiles[req.id] || !(req.name || '').trim()) return sendResponse({status: 'err'});
                profiles[req.id].name = req.name.trim().slice(0, 40);
                await chrome.storage.local.set({profiles});
                sendResponse({status: 'ok'});
            })();
            return true;
        }

        case 'profile_delete': {
            (async () => {
                const {profiles = {}, active_profile} = await chrome.storage.local.get(['profiles', 'active_profile']);
                if (!profiles[req.id] || Object.keys(profiles).length <= 1) return sendResponse({status: 'err'});
                delete profiles[req.id];

                const patch = {profiles};
                if (active_profile === req.id) {
                    patch.active_profile = Object.keys(profiles)[0];
                    if (proxyEnabled) {
                        const p = readJSON(profiles[patch.active_profile].proxy_current);
                        if (p && p.ip && p.port) {
                            await applyProxy(p, true);
                        } else {
                            await disableProxy();
                        }
                    }
                }
                await chrome.storage.local.set(patch);
                sendResponse({status: 'ok', active: patch.active_profile || active_profile});
            })();
            return true;
        }

        case 'profile_switch': {
            (async () => {
                const {profiles = {}} = await chrome.storage.local.get('profiles');
                if (!profiles[req.id]) return sendResponse({status: 'err'});
                await chrome.storage.local.set({active_profile: req.id});
                if (proxyEnabled) {
                    const p = readJSON(profiles[req.id].proxy_current);
                    if (p && p.ip && p.port) {
                        await applyProxy(p, true); // live-switch to the new profile's proxy + rules
                    } else {
                        await disableProxy();
                    }
                }
                sendResponse({status: 'ok'});
            })();
            return true;
        }

        case 'checks_begin': {
            beginChecks().then(sendResponse);
            return true;
        }

        case 'check_one': {
            checkOne(req.ip, req.port).then(sendResponse);
            return true;
        }

        case 'checks_end': {
            endChecks(req.session).then(() => sendResponse({status: 'ok'}));
            return true;
        }

        case 'check_current': {
            checkCurrent().then(sendResponse);
            return true;
        }
    }
});
