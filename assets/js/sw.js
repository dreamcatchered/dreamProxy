/* dreamProxy — service worker
   Proxy switching + domain rules (black/white) + liveness checks + domain collector */

const DEFAULTS = {
    proxy_current: '',
    proxy_list: '',
    rules_mode: 'black',
    rules_black: '',
    rules_white: '',
    reload_current_tab: false,
    reload_other_tabs: false,
    remove_cookies: false,
    remove_cache: false,
    proxy_local: false,
};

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

    // blacklist with no rules and no local bypass = plain proxy, no PAC overhead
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

    const {rules_mode = 'black', rules_black = '', rules_white = '', proxy_local = false} =
        await chrome.storage.local.get(['rules_mode', 'rules_black', 'rules_white', 'proxy_local']);
    const patterns = buildPatterns(rules_mode === 'white' ? rules_white : rules_black);

    await chrome.proxy.settings.set({
        value: buildConfig(ip, Number(port), rules_mode, patterns, !!proxy_local),
        scope: 'regular',
    });

    proxyEnabled = true;
    proxyAuth = user && pass ? {user, pass} : null;
    await chrome.storage.local.set({proxy_current: JSON.stringify({ip, port, user, pass})});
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
    const {
        reload_current_tab,
        reload_other_tabs,
        remove_cookies,
        remove_cache,
    } = await chrome.storage.local.get(['reload_current_tab', 'reload_other_tabs', 'remove_cookies', 'remove_cache']);

    if (reload_current_tab || reload_other_tabs) {
        const wins = await chrome.windows.getAll({populate: true});
        for (const w of wins) {
            for (const t of w.tabs) {
                if (reload_current_tab && t.active) chrome.tabs.reload(t.id, {bypassCache: true});
                if (reload_other_tabs && !t.active) chrome.tabs.reload(t.id, {bypassCache: true});
            }
        }
    }

    if (remove_cookies) await chrome.browsingData.removeCookies({});
    if (remove_cache) await chrome.browsingData.removeCache({});
}


/* ------------------------------------------------------------------ */
/* Proxy list parsing (ip:port / ip:port:user:pass / user:pass@ip:port)*/
/* ------------------------------------------------------------------ */

function parseProxyList(raw) {
    let pendingComment = '';

    return String(raw || '').split(/\r?\n/).reduce((out, rawLine) => {
        const line = rawLine.trim();
        if (!line) {
            pendingComment = '';
            return out;
        }
        if (line.startsWith('#')) {
            pendingComment = line.slice(1).trim();
            return out;
        }

        const idx = line.indexOf('#');
        const text = idx === -1 ? line : line.slice(0, idx).trim();
        const inlineComment = idx === -1 ? '' : line.slice(idx + 1).trim();

        let ip, port, user = '', pass = '';
        if (text.includes('@')) {
            const [auth, host] = text.split('@');
            [user, pass] = auth.split(':');
            [ip, port] = host.split(':');
        } else {
            [ip, port, user = '', pass = ''] = text.split(':');
        }

        if (!ip || !port || ((!!user) ^ (!!pass))) {
            pendingComment = '';
            return out;
        }

        out.push({ip, port, user, pass, commentBefore: pendingComment, commentAfter: inlineComment});
        pendingComment = '';
        return out;
    }, []);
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

    // migrate old exclude_urls -> rules_black
    const {exclude_urls, rules_black} = await chrome.storage.local.get(['exclude_urls', 'rules_black']);
    if (exclude_urls && !rules_black) await chrome.storage.local.set({rules_black: exclude_urls});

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

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.rules_black || changes.rules_white || changes.rules_mode || changes.proxy_local) reapplyRulesIfEnabled();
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
            const list = parseProxyList(req.data);
            chrome.storage.local.set({proxy_list: JSON.stringify(list)})
                .then(() => sendResponse({status: 'ok', saved: list.length}));
            return true;
        }

        case 'set_option': {
            chrome.storage.local.set({[req.key]: req.val}).then(() => sendResponse({status: 'ok'}));
            return true;
        }

        case 'count_rules': {
            sendResponse({count: countRules(req.data)});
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
