/* dreamProxy — popup (vanilla JS, no frameworks) */

const $ = s => document.querySelector(s);

const OPTION_KEYS = ['reload_current_tab', 'reload_other_tabs', 'remove_cookies', 'remove_cache', 'proxy_local'];

const state = {
    profiles: {},        // id -> profile object
    activeProfile: '',
    list: [],
    current: null,
    mode: 'all',
    view: 'simple',
    connecting: false,
    checks: {},          // "ip:port" -> {alive, ms, code}
    checking: false,
    geocoding: false,
    currentHost: '',
    domains: [],
    importDirty: false,  // textarea has edits that must not be overwritten
};


/* ---------------- i18n ---------------- */

function i18n() {
    const html = document.documentElement;
    html.innerHTML = html.innerHTML.replace(/__MSG_(\w+)__/g, (_, key) =>
        chrome.i18n.getMessage(key) || ''
    );
}

const msg = (key, subs) => chrome.i18n.getMessage(key, subs) || '';


/* ---------------- helpers ---------------- */

const send = m => chrome.runtime.sendMessage(m);

function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 1800);
}

function showTab(name) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === `panel-${name}`));
}


/* ---------------- view: simple / full ---------------- */

async function setView(view) {
    state.view = view;
    await chrome.storage.local.set({ui_view: view});
    renderView();
}

function renderView() {
    const simple = state.view === 'simple';
    $('#view-simple').hidden = !simple;
    $('#view-full').hidden = simple;
    $('#view-switch').dataset.active = state.view;
    document.querySelectorAll('#view-switch .view-opt').forEach(b =>
        b.classList.toggle('active', b.dataset.view === state.view));
    paintViewSlider();
}

// the gray slider is sized and placed on the active label itself,
// so 'simple' and a longer word get the same neat pill
function paintViewSlider() {
    const act = $('#view-switch .view-opt.active');
    if (!act) return;
    const sl = $('#view-slider');
    sl.style.width = `${act.offsetWidth}px`;
    sl.style.transform = `translateX(${act.offsetLeft}px)`;
}

const pkey = p => `${p.ip}:${p.port}`;

function readJSON(str, fallback) {
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function prof() {
    return state.profiles[state.activeProfile] || {};
}

// pull the profiles back after the service worker wrote to them, so the UI never
// renders a stale list/rules copy it happened to load when the popup opened
async function syncProfiles() {
    const {profiles} = await chrome.storage.local.get('profiles');
    if (profiles) state.profiles = profiles;
}

// read-modify-write the active profile
async function patchProfile(patch) {
    const {profiles} = await chrome.storage.local.get('profiles');
    if (!profiles || !profiles[state.activeProfile]) return;
    profiles[state.activeProfile] = {...profiles[state.activeProfile], ...patch};
    await chrome.storage.local.set({profiles});
    state.profiles = profiles;
}


/* ---------------- country names ---------------- */

let _displayNames = null;

// localized country name straight from ICU — no lookup table, no network
function countryName(cc) {
    if (!_displayNames) {
        try {
            _displayNames = new Intl.DisplayNames([chrome.i18n.getUILanguage() || 'en'], {type: 'region'});
        } catch {
            _displayNames = false;
        }
    }
    if (!_displayNames) return cc;
    try {
        return _displayNames.of(cc.toUpperCase()) || cc;
    } catch {
        return cc;
    }
}


/* ---------------- profiles (all inline, no dialogs) ---------------- */

let pendingDel = null; // {id, timer} — two-click delete confirmation


function renderProfiles() {
    const bar = $('#profiles');
    bar.textContent = '';

    for (const [id, p] of Object.entries(state.profiles)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'prof' + (id === state.activeProfile ? ' active' : '');
        chip.dataset.id = id;

        if (pendingDel && pendingDel.id === id) {
            chip.classList.add('confirm');
            chip.textContent = `× ${msg('CONFIRM_DEL')}`;
        } else {
            const name = document.createElement('span');
            name.textContent = p.name || id;
            chip.append(name);

            if (id === state.activeProfile) {
                const x = document.createElement('span');
                x.className = 'x';
                x.textContent = '×';
                x.title = msg('PROFILE_DELETE');
                chip.append(x);
            }
        }

        chip.addEventListener('click', e => {
            if (chip.querySelector('input')) return; // rename in progress
            if (e.target.classList.contains('x') || chip.classList.contains('confirm')) {
                requestDelete(id);
            } else {
                switchProfile(id);
            }
        });
        chip.addEventListener('dblclick', () => renameInline(id, chip));

        bar.append(chip);
    }

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'prof prof-add';
    add.textContent = '+';
    add.title = msg('PROFILE_NEW');
    add.addEventListener('click', createInline);
    bar.append(add);
}

async function loadProfiles() {
    const st = await chrome.storage.local.get(['profiles', 'active_profile']);
    state.profiles = st.profiles || {};
    state.activeProfile = st.active_profile && state.profiles[st.active_profile]
        ? st.active_profile
        : Object.keys(state.profiles)[0] || '';
    renderProfiles();
}

// "+" -> inline name field right in the bar; Enter creates, Esc/blur cancels
function createInline() {
    renderProfiles();
    const bar = $('#profiles');
    if (bar.querySelector('.chip-input')) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'chip-input';
    input.maxLength = 40;
    input.placeholder = msg('PROFILE_NAME_PROMPT');
    bar.insertBefore(input, bar.lastElementChild);
    input.focus();

    let done = false;
    const cancel = () => {
        if (done) return;
        done = true;
        input.remove();
    };

    input.addEventListener('keydown', async e => {
        if (e.key === 'Escape') return cancel();
        if (e.key !== 'Enter') return;
        const name = input.value.trim();
        if (!name) return cancel();
        done = true;
        input.disabled = true;
        const res = await send({action: 'profile_create', name});
        if (!res || res.status !== 'ok') {
            toast(msg('ERR'));
            renderProfiles();
            return;
        }
        await loadProfiles();          // SW made the new profile active
        loadProfileData();
        await refreshCurrent();
        toast(msg('CREATED'));
    });
    input.addEventListener('blur', cancel);
}

// dblclick -> rename in place; Enter saves, Esc/blur cancels
function renameInline(id, chip) {
    const p = state.profiles[id];
    if (!p || chip.querySelector('input')) return;

    chip.textContent = '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'chip-input';
    input.maxLength = 40;
    input.value = p.name || '';
    chip.append(input);
    input.focus();
    input.select();

    let done = false;
    const finish = async () => {
        if (done) return;
        done = true;
        const name = input.value.trim();
        if (name && name !== p.name) {
            await send({action: 'profile_rename', id, name});
            await loadProfiles();
            return;
        }
        renderProfiles();
    };

    input.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            done = true;
            renderProfiles();
        }
        if (e.key === 'Enter') finish();
    });
    input.addEventListener('blur', finish);
}

// first click on × arms it for 2.5s, second click deletes
function requestDelete(id) {
    if (pendingDel && pendingDel.id === id) {
        clearTimeout(pendingDel.timer);
        pendingDel = null;
        doDelete(id);
        return;
    }
    if (pendingDel) clearTimeout(pendingDel.timer);
    pendingDel = {id, timer: setTimeout(() => {
        pendingDel = null;
        renderProfiles();
    }, 2500)};
    renderProfiles();
}

async function doDelete(id) {
    if (Object.keys(state.profiles).length <= 1) {
        renderProfiles();
        return toast(msg('PROFILE_LAST'));
    }
    const res = await send({action: 'profile_delete', id});
    if (!res || res.status !== 'ok') return toast(msg('ERR'));
    state.activeProfile = res.active;
    await loadProfiles();
    loadProfileData();
    await refreshCurrent();
    toast(msg('DELETED'));
}

async function switchProfile(id) {
    if (id === state.activeProfile) return;
    await flushRulesEdit(); // don't lose unsaved textarea edits
    const res = await send({action: 'profile_switch', id});
    if (!res || res.status !== 'ok') return toast(msg('ERR'));
    await loadProfiles();
    loadProfileData();
    await refreshCurrent();
    toast(prof().name);
}


/* ---------------- status ---------------- */

// locate a proxy entry (with its country) in the list by identity, not by index
function matches(p, q) {
    return !!q && p.ip === q.ip && String(p.port) === String(q.port)
        && (p.user || '') === (q.user || '') && (p.pass || '') === (q.pass || '');
}

function setCheckRes(text, note) {
    ['#check-res', '#s-res'].forEach(sel => {
        const el = $(sel);
        el.textContent = text;
        el.classList.toggle('ok', note === 'ok');
        el.classList.toggle('bad', note === 'bad');
    });
}

function paintModeSwitches() {
    ['#s-mode', '#mode-switch'].forEach(sel => {
        const box = $(sel);
        box.dataset.mode = state.mode;
        box.querySelectorAll('.mode-opt').forEach(b =>
            b.classList.toggle('active', b.dataset.mode === state.mode));
    });
}

function renderStatus() {
    const on = !!state.current;
    const connecting = state.connecting && !on;
    const caption = msg(connecting ? 'CONNECTING' : on ? 'STATUS_ON' : 'STATUS_OFF');

    $('#st-dot').classList.toggle('on', on);
    $('.head-status').classList.toggle('on', on);
    $('#st-caption').textContent = caption;
    const display = $('#st-display');
    display.textContent = on ? `${state.current.ip}:${state.current.port}` : 'off';
    display.classList.toggle('off', !on);
    $('#btn-power').textContent = msg(connecting ? 'CONNECTING' : on ? 'BTN_DISCONNECT' : 'BTN_CONNECT');
    $('#btn-check').disabled = !on;

    // simple view
    $('#s-dot').classList.toggle('on', on);
    $('#s-cap').textContent = caption;
    const power = $('#btn-power-s');
    power.classList.toggle('on', on);
    power.classList.toggle('connecting', connecting);

    const name = $('#loc-name');
    const ip = $('#loc-ip');
    if (on) {
        const entry = state.list.find(p => matches(p, state.current));
        if (entry && entry.cc) {
            name.textContent = countryName(entry.cc);
            name.classList.remove('muted');
            ip.textContent = `${state.current.ip}:${state.current.port}`;
        } else {
            name.textContent = `${state.current.ip}:${state.current.port}`;
            name.classList.add('muted');
            ip.textContent = '';
        }
    } else {
        name.textContent = caption;
        name.classList.add('muted');
        ip.textContent = '';
    }

    const idle = !state.list.length;
    $('#loc-prev').disabled = idle;
    $('#loc-next').disabled = idle;
}

async function refreshCurrent() {
    const {proxy_current = ''} = await chrome.storage.local.get('proxy_current');
    state.current = proxy_current ? readJSON(proxy_current, null) : null;
    if (state.current && (!state.current.ip || !state.current.port)) state.current = null;
    renderStatus();
    renderProxyRows();
}


/* ---------------- proxies ---------------- */

const metaSep = () => {
    const s = document.createElement('span');
    s.className = 'psep';
    s.textContent = '·';
    return s;
};

const noteNode = text => {
    const n = document.createElement('span');
    n.className = 'pnote';
    n.textContent = text;
    return n;
};

function renderProxyRows() {
    const box = $('#plist');
    box.textContent = '';

    if (!state.list.length) {
        const empty = document.createElement('div');
        empty.className = 'pempty';
        empty.textContent = msg('PROXIES_EMPTY');
        box.append(empty);
        return;
    }

    let group = null;
    state.list.forEach((p, i) => {
        // a "# caption" line in the import text becomes a heading over its entry
        const head = (p.commentBefore || '').trim();
        if (head && head !== group) {
            group = head;
            const h = document.createElement('div');
            h.className = 'pgroup';
            h.textContent = head;
            box.append(h);
        }

        const cur = state.current
            && state.current.ip === p.ip && state.current.port === p.port
            && state.current.user === p.user && state.current.pass === p.pass;

        const row = document.createElement('div');
        row.className = 'prow' + (cur ? ' current' : '');

        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'pmain';
        main.dataset.key = pkey(p);

        const dot = document.createElement('span');
        dot.className = 'pdot';
        const chk = state.checks[pkey(p)];
        if (chk) dot.classList.add(chk.alive ? 'alive' : 'dead');

        const addr = document.createElement('span');
        addr.className = 'paddr';
        addr.textContent = `${p.ip}:${p.port}`;

        const meta = document.createElement('span');
        meta.className = 'pmeta';
        const note = (p.commentAfter || '').trim();

        if (p.cc) {
            // a country plate: Windows/macOS/Linux all render regional-indicator
            // emoji differently (or not at all), a coded flag does not
            const flag = document.createElement('span');
            flag.className = 'pflag';
            flag.textContent = p.cc.toUpperCase();

            const country = document.createElement('span');
            country.className = 'pcountry';
            country.textContent = countryName(p.cc);

            meta.append(flag, country);
            if (note) meta.append(metaSep(), noteNode(note));
        } else if (note) {
            meta.append(noteNode(note));
        }

        const lat = document.createElement('span');
        lat.className = 'plat';
        lat.textContent = chk ? (chk.alive ? `${chk.ms} ms` : msg(chk.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD')) : '';

        main.append(dot, addr, meta, lat);
        main.title = [p.cc ? countryName(p.cc) : '', head, note].filter(Boolean).join(' · ');
        main.addEventListener('click', () => selectProxy(p));

        const move = document.createElement('span');
        move.className = 'pmove';
        [[-1, '↑', 'PROXY_UP'], [1, '↓', 'PROXY_DOWN']].forEach(([step, glyph, key]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pmbtn';
            b.textContent = glyph;
            b.title = msg(key);
            const to = i + step;
            if (to < 0 || to >= state.list.length) b.disabled = true;
            else b.addEventListener('click', () => moveProxy(i, to));
            move.append(b);
        });

        row.append(main, move);
        box.append(row);
    });
}

// persist a manual reorder; the worker owns the stored order and hands it back
async function moveProxy(from, to) {
    const res = await send({action: 'move_proxy', from, to});
    if (!res || res.status !== 'ok' || !Array.isArray(res.list)) return toast(msg('ERR'));
    state.list = res.list;
    renderProxyRows();
    renderImportBox(true);
    syncProfiles();
}

function updateProxyRow(p) {
    const main = $(`#plist .pmain[data-key="${CSS.escape(pkey(p))}"]`);
    if (!main) return;
    const chk = state.checks[pkey(p)];
    const dot = main.querySelector('.pdot');
    dot.classList.toggle('alive', !!(chk && chk.alive));
    dot.classList.toggle('dead', !!(chk && !chk.alive));
    main.querySelector('.plat').textContent = chk
        ? (chk.alive ? `${chk.ms} ms` : msg(chk.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD'))
        : '';
}

async function selectProxy(p) {
    await send({action: 'set_proxy', data: {ip: p.ip, port: p.port, user: p.user, pass: p.pass}});
    state.current = {ip: p.ip, port: p.port, user: p.user, pass: p.pass};
    renderStatus();
    renderProxyRows();
    await syncProfiles(); // the SW stored proxy_current into the profile
}

async function checkAll() {
    if (state.checking || !state.list.length) return;
    state.checking = true;

    const {session} = await send({action: 'checks_begin'});
    const queue = [...state.list];

    const worker = async () => {
        while (queue.length) {
            const p = queue.shift();
            const res = await send({action: 'check_one', ip: p.ip, port: p.port});
            if (res) {
                state.checks[pkey(p)] = res;
                updateProxyRow(p);
            }
        }
    };

    await Promise.all(Array.from({length: Math.min(6, state.list.length)}, worker));
    await send({action: 'checks_end', session});

    state.checking = false;
    const ok = state.list.filter(p => state.checks[pkey(p)]?.alive).length;
    toast(`${ok}/${state.list.length} ${msg('RES_ALIVE')}`);
}

async function checkCurrent() {
    if (!state.current) return;
    setCheckRes(`↗ ${msg('CHECKING')}`);
    const res = await send({action: 'check_current'});
    if (!res) return setCheckRes(`↗ ${msg('ERR')}`, 'bad');
    if (res.alive) setCheckRes(`↗ ${msg('RES_ONLINE')} · ${res.ms} ms`, 'ok');
    else setCheckRes(`↗ ${msg(res.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD')}`, 'bad');
}

/* ---------------- import ---------------- */

// list -> text, the inverse of the service worker parser: caption above the entry,
// country code + comment behind a '#'. The ISO code is written rather than the
// flag emoji so it stays readable in a monospace box on every platform.
function proxyListToText(list) {
    return list.map(p => {
        const head = (p.commentBefore || '').trim();
        const tail = [(p.cc || '').toUpperCase(), (p.commentAfter || '').trim()].filter(Boolean).join(' ');
        return [
            ...(head ? [`# ${head}`] : []),
            `${p.user && p.pass ? `${p.user}:${p.pass}@` : ''}${p.ip}:${p.port}`
                + (tail ? ` # ${tail}` : ''),
        ].join('\n');
    }).join('\n');
}

function renderImportBox(force = false) {
    const ta = $('#import_proxy');
    if (state.importDirty && !force) return; // never stomp a half-typed edit
    ta.value = proxyListToText(state.list);
    state.importDirty = false;
}

function renderImportMeta(text, skipped) {
    const el = $('#import-meta');
    el.textContent = '';
    if (skipped && skipped.length) {
        el.className = 'imeta bad';
        el.append(`${msg('IMPORT_SKIPPED')} `);
        skipped.slice(0, 3).forEach((line, i) => {
            if (i) el.append(', ');
            const code = document.createElement('code');
            code.textContent = line;
            el.append(code);
        });
        if (skipped.length > 3) el.append(` +${skipped.length - 3}`);
        return;
    }
    el.className = 'imeta';
    el.textContent = text || msg('IMPORT_HINT');
}

async function saveImport() {
    const res = await send({action: 'save_proxylist', data: $('#import_proxy').value.trim()});
    if (!res || res.status !== 'ok') return toast(msg('ERR'));

    // render exactly what the worker parsed and stored — never a re-read that
    // could still hold the copy loaded when the popup opened
    state.list = Array.isArray(res.list) ? res.list : [];
    renderProxyRows();
    renderImportBox(true);
    renderImportMeta(null, res.skipped);
    syncProfiles();

    const bad = res.skipped && res.skipped.length;
    if (!res.saved) toast(msg('EMPTY_LIST'));
    else toast(bad
        ? `${res.saved} ${msg('SAVED')} · ${res.skipped.length} ${msg('SKIPPED_N')}`
        : `${res.saved} ${msg('SAVED')}`);
}

function loadList() {
    const list = readJSON(prof().proxy_list, []);
    state.list = Array.isArray(list) ? list : [];
    renderProxyRows();
}

async function resolveGeo() {
    if (state.geocoding || !state.list.length) return;
    const todo = state.list.filter(p => !p.cc).length;
    if (!todo) return toast(msg('GEO_DONE'));

    state.geocoding = true;
    const btn = $('#btn-geo');
    $('#btn-geo-label').textContent = msg('GEO_BUSY');
    btn.classList.add('busy');

    const res = await send({action: 'geo_resolve'});
    state.geocoding = false;
    btn.classList.remove('busy');
    $('#btn-geo-label').textContent = msg('PROXIES_GEO');

    if (!res || res.status !== 'ok') return toast(msg('ERR'));

    state.list = Array.isArray(res.list) ? res.list : state.list;
    renderProxyRows();
    renderImportBox(true);
    syncProfiles();

    toast(res.known ? `${res.known} ${msg('GEO_FOUND')}` : msg('GEO_FAIL'));
}


/* ---------------- rules ---------------- */

function rulesKey() {
    return state.mode === 'white' ? 'rules_white' : 'rules_black';
}

function renderRules() {
    const m = prof().rules_mode;
    state.mode = m === 'white' || m === 'black' ? m : 'all';
    paintModeSwitches();
    $('#rules-wrap').hidden = state.mode === 'all';
    $('#rules-all').hidden = state.mode !== 'all';
    $('#rules').value = prof()[rulesKey()] || '';
    updateRulesCount();
}

async function updateRulesCount() {
    const res = await send({action: 'count_rules', data: $('#rules').value});
    $('#rules-count').textContent = res ? msg('RULES_COUNT', [String(res.count)]) : '';
}

async function saveRules(raw) {
    await patchProfile({[rulesKey()]: raw});
    toast(msg('SAVED'));
}

// save textarea edits if the user changed them (called before profile switch)
async function flushRulesEdit() {
    const val = $('#rules').value.trimEnd();
    if (val !== (prof()[rulesKey()] || '').trimEnd()) await patchProfile({[rulesKey()]: val});
}

async function appendRules(lines, targetMode) {
    const key = targetMode === 'white' ? 'rules_white' : 'rules_black';
    const existing = new Set(String(prof()[key] || '').split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean));
    const fresh = lines.filter(l => l && !existing.has(l.trim().toLowerCase()));
    if (!fresh.length) return 0;
    const next = (prof()[key] ? prof()[key].trimEnd() + '\n' : '') + fresh.join('\n');
    await patchProfile({[key]: next});
    if (targetMode === state.mode) {
        $('#rules').value = next;
        await updateRulesCount();
    }
    return fresh.length;
}


/* ---------------- domains ---------------- */

function renderDomains() {
    const hostEl = $('#domains-host');
    const box = $('#dlist');
    box.textContent = '';

    if (!state.currentHost) {
        hostEl.textContent = msg('DOMAINS_EMPTY');
        return;
    }

    hostEl.textContent = `${state.currentHost} · ${state.domains.length}`;

    const all = [state.currentHost, ...state.domains];
    all.forEach((d, i) => {
        const label = document.createElement('label');
        label.className = 'drow' + (i === 0 ? ' main' : '');

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = d;
        cb.checked = i !== 0;

        const bx = document.createElement('span');
        bx.className = 'box';

        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = d;

        label.append(cb, bx, name);
        box.append(label);
    });
}

async function loadDomains() {
    try {
        const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
        if (!tab || !tab.url) return;
        const host = new URL(tab.url).hostname;
        if (!host) return;
        state.currentHost = host;
    } catch {
        return;
    }

    const {domain_store} = await chrome.storage.local.get('domain_store');
    const list = domain_store?.[state.currentHost];
    state.domains = Array.isArray(list) ? list : [];
    renderDomains();
}

function selectedDomains() {
    return [...document.querySelectorAll('#dlist input:checked')].map(i => i.value);
}

/* the root of a host: "a.b.example.com" -> "example.com", "example.com" -> itself */
function rootDomain(host) {
    const s = String(host || '');
    const parts = s.split('.');
    return parts.length <= 2 ? s : parts.slice(-2).join('.');
}

// is a rules line — the site's host, possibly with a leading "*." — part of the
// site's cluster: the site itself, its root domain, every subdomain of the root,
// and the third-party hosts the site called while browsing (remembered in domain_store)
function inSiteCluster(line, site, thirdPartyHosts) {
    let h = String(line || '').trim().toLowerCase();
    if (!h) return false;
    if (h.startsWith('*.')) h = h.slice(2);
    if (!h) return false;

    const s = String(site || '').trim().toLowerCase();
    const root = rootDomain(s);

    if (h === s || h === root) return true;
    if (root && (h.endsWith('.' + root) || h.endsWith('.' + s))) return true;

    return thirdPartyHosts.has(h);
}

// remove from the active profile's rules the whole cluster of the current site:
// its own host, the root domain, every subdomain of it, and the third-party
// domains the site called — the counterpart of "add current site"
async function removeSiteFromRules() {
    if (!state.currentHost) {
        toast(msg('DOMAINS_EMPTY'));
        return;
    }
    const key = rulesKey();
    const thirdPartyHosts = new Set(
        (state.domains || []).map(d => String(d).trim().toLowerCase()).filter(Boolean),
    );

    const kept = [];
    let removed = 0;
    for (const line of String(prof()[key] || '').split(/\r?\n/)) {
        if (inSiteCluster(line, state.currentHost, thirdPartyHosts)) { removed++; continue; }
        kept.push(line);
    }
    if (!removed) return toast(msg('DOMAINS_REMOVE_NONE'));

    await patchProfile({[key]: kept.join('\n')});
    renderRules();
    toast(msg('DOMAINS_REMOVED', [String(removed)]));
}


/* ---------------- settings ---------------- */

function renderSettings() {
    OPTION_KEYS.forEach(key => { $('#' + key).checked = !!prof()[key]; });
}

function bindSettings() {
    OPTION_KEYS.forEach(key => {
        $('#' + key).addEventListener('change', function () {
            patchProfile({[this.id]: this.checked});
        });
    });
}


/* ---------------- profile data (lists / rules / settings) ---------------- */

function loadProfileData() {
    loadList();
    renderImportBox(true); // a different profile: its own text, edits included
    renderImportMeta();
    renderRules();
    renderSettings();
}


/* ---------------- init ---------------- */

async function addCurrentSiteToRules() {
    if (!state.currentHost) {
        toast(msg('DOMAINS_EMPTY'));
        return;
    }
    // the site's own host + every third-party domain collected while browsing it
    const added = await appendRules([state.currentHost, ...state.domains], state.mode);
    toast(added ? `${added} ${msg('ADDED')}` : msg('ALREADY_THERE'));
}

async function switchMode(mode) {
    if (mode === state.mode) return;
    await flushRulesEdit(); // keep unsaved edits: store them before flipping
    state.mode = mode;
    await patchProfile({rules_mode: mode});
    renderRules();
}

// success burst behind the power button, ~2s of rising bubbles
function popBubbles() {
    const stage = $('.s-stage');
    if (!stage) return;
    for (let k = 0; k < 14; k++) {
        const b = document.createElement('span');
        b.className = 'bubble';
        // higher bubbles travel further, so the burst stays inside the stage
        const y = 6 + Math.random() * 92;
        const rise = Math.max(28, Math.min(70, 138 - y));
        b.style.setProperty('--s', `${(3 + Math.random() * 9).toFixed(1)}px`);
        b.style.setProperty('--dx', `${(Math.random() * 110 - 55).toFixed(0)}px`);
        b.style.setProperty('--y', `${y.toFixed(0)}px`);
        b.style.setProperty('--rise', `-${rise.toFixed(0)}px`);
        b.style.setProperty('--delay', `${(Math.random() * 450).toFixed(0)}ms`);
        stage.append(b);
        setTimeout(() => b.remove(), 2600);
    }
}

async function toggleTo(p) {
    if (state.connecting) return;
    state.connecting = true;
    renderStatus(); // "connecting" while the switch is in flight
    popBubbles();
    await selectProxy(p);
    state.connecting = false;
    setCheckRes(''); // a fresh connect: the old latency is irrelevant
    renderStatus();
    checkCurrent(); // end-to-end ping of the newly applied proxy
}

// location arrows: step through the list, wrapping around at both ends
async function cycleProxy(dir) {
    if (!state.list.length || state.connecting) return;
    let i = state.list.findIndex(p => matches(p, state.current));
    if (i === -1) {
        i = state.list.findIndex(p => matches(p, readJSON(prof().proxy_last, null)));
        if (i === -1) i = dir > 0 ? -1 : 0;
    }
    await toggleTo(state.list[(i + dir + state.list.length) % state.list.length]);
}

async function powerToggle() {
    if (state.connecting) return;
    if (state.current) {
        await send({action: 'disable_proxy'});
        state.current = null;
        renderStatus();
        renderProxyRows();
        return;
    }
    if (!state.list.length) return toast(msg('PROXIES_EMPTY'));

    // come back to the proxy that was in use, not to the head of the list
    const last = readJSON(prof().proxy_last, null);
    const target = state.list.find(p => matches(p, last)) || state.list[0];
    await toggleTo(target);
}


document.addEventListener('DOMContentLoaded', async () => {
    i18n();

    $('#view-switch').addEventListener('click', e => {
        const b = e.target.closest('.view-opt');
        if (b) setView(b.dataset.view);
    });

    $('#btn-power').addEventListener('click', powerToggle);
    $('#btn-power-s').addEventListener('click', powerToggle);
    $('#loc-prev').addEventListener('click', () => cycleProxy(-1));
    $('#loc-next').addEventListener('click', () => cycleProxy(1));
    $('#btn-check').addEventListener('click', checkCurrent);
    $('#s-check').addEventListener('click', e => {
        e.preventDefault();
        checkCurrent();
    });
    $('#s-add').addEventListener('click', async e => {
        e.preventDefault();
        await setView('full');
        showTab('proxies');
        const box = $('#import-box');
        if (box.hidden) {
            box.hidden = false;
            renderImportMeta();
        }
        $('#import_proxy').focus();
    });
    $('#btn-check-all').addEventListener('click', e => {
        e.preventDefault();
        checkAll();
    });
    $('#btn-geo').addEventListener('click', e => {
        e.preventDefault();
        resolveGeo();
    });

    $('#btn-import-toggle').addEventListener('click', e => {
        e.preventDefault();
        const box = $('#import-box');
        box.hidden = !box.hidden;
        if (!box.hidden) $('#import_proxy').focus();
    });
    $('#import_proxy').addEventListener('input', () => {
        state.importDirty = true;
        renderImportMeta();
    });
    $('#btn-save-list').addEventListener('click', saveImport);

    $('#tabs').addEventListener('click', e => {
        const b = e.target.closest('.tab');
        if (b) showTab(b.dataset.tab);
    });

    $('#mode-switch').addEventListener('click', e => {
        const b = e.target.closest('.mode-opt');
        if (b) switchMode(b.dataset.mode);
    });
    $('#s-mode').addEventListener('click', e => {
        const b = e.target.closest('.mode-opt');
        if (b) switchMode(b.dataset.mode);
    });
    $('#btn-save-rules').addEventListener('click', () => saveRules($('#rules').value.trimEnd()));
    $('#rules').addEventListener('input', updateRulesCount);
    $('#btn-add-current').addEventListener('click', async e => {
        e.preventDefault();
        await addCurrentSiteToRules();
    });
    $('#btn-export-rules').addEventListener('click', e => {
        e.preventDefault();
        const val = $('#rules').value.trim();
        if (!val) {
            toast(msg('EMPTY_LIST'));
            return;
        }
        const lines = val.split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).length;
        const text = `# dreamProxy ${state.mode} — ${lines}\n\n${val}\n`;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([text], {type: 'text/plain'}));
        a.download = `dreamproxy-${state.mode}.txt`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });

    $('#btn-dom-black').addEventListener('click', async () => {
        const added = await appendRules(selectedDomains(), 'black');
        toast(added ? `${added} ${msg('ADDED')}` : msg('NOTHING_TO_ADD'));
    });
    $('#btn-dom-white').addEventListener('click', async () => {
        const added = await appendRules(selectedDomains(), 'white');
        toast(added ? `${added} ${msg('ADDED')}` : msg('NOTHING_TO_ADD'));
    });
    $('#btn-dom-copy').addEventListener('click', () => {
        const text = [state.currentHost, ...state.domains].join('\n');
        if (!state.currentHost) return;
        navigator.clipboard.writeText(text).then(
            () => toast(msg('COPIED')),
            () => toast(msg('COPY_ERR')),
        );
    });
    $('#btn-dom-remove').addEventListener('click', () => {
        removeSiteFromRules();
    });

    bindSettings();

    const {ui_view = 'simple'} = await chrome.storage.local.get('ui_view');
    state.view = ui_view === 'full' ? 'full' : 'simple';

    await loadProfiles();
    loadProfileData();
    await Promise.all([loadDomains(), refreshCurrent(), renderView()]);
    document.fonts.ready.then(paintViewSlider); // re-measure once Manrope is loaded

    document.body.style.display = '';
});
