/* dreamProxy — popup (vanilla JS, no frameworks) */

const $ = s => document.querySelector(s);

const OPTION_KEYS = ['reload_current_tab', 'reload_other_tabs', 'remove_cookies', 'remove_cache', 'proxy_local'];

const state = {
    profiles: {},        // id -> profile object
    activeProfile: '',
    list: [],
    current: null,
    mode: 'black',
    checks: {},          // "ip:port" -> {alive, ms, code}
    checking: false,
    currentHost: '',
    domains: [],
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

// read-modify-write the active profile
async function patchProfile(patch) {
    const {profiles} = await chrome.storage.local.get('profiles');
    if (!profiles || !profiles[state.activeProfile]) return;
    profiles[state.activeProfile] = {...profiles[state.activeProfile], ...patch};
    await chrome.storage.local.set({profiles});
    state.profiles = profiles;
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

function renderStatus(checkText) {
    const on = !!state.current;
    $('#st-dot').classList.toggle('on', on);
    $('.head-status').classList.toggle('on', on);
    $('#st-caption').textContent = msg(on ? 'STATUS_ON' : 'STATUS_OFF');
    const display = $('#st-display');
    display.textContent = on ? `${state.current.ip}:${state.current.port}` : 'off';
    display.classList.toggle('off', !on);
    $('#btn-power').textContent = msg(on ? 'BTN_DISCONNECT' : 'BTN_CONNECT');
    $('#btn-check').disabled = !on;
    if (checkText !== undefined) $('#check-res').textContent = checkText;
}

async function refreshCurrent() {
    const {proxy_current = ''} = await chrome.storage.local.get('proxy_current');
    state.current = proxy_current ? readJSON(proxy_current, null) : null;
    if (state.current && (!state.current.ip || !state.current.port)) state.current = null;
    renderStatus();
    renderProxyRows();
}


/* ---------------- proxies ---------------- */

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

    state.list.forEach(p => {
        const cur = state.current
            && state.current.ip === p.ip && state.current.port === p.port
            && state.current.user === p.user && state.current.pass === p.pass;

        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'prow' + (cur ? ' current' : '');
        row.dataset.key = pkey(p);

        const dot = document.createElement('span');
        dot.className = 'pdot';
        const chk = state.checks[pkey(p)];
        if (chk) dot.classList.add(chk.alive ? 'alive' : 'dead');

        const addr = document.createElement('span');
        addr.className = 'paddr';
        addr.textContent = `${p.ip}:${p.port}`;

        const note = document.createElement('span');
        note.className = 'pnote';
        note.textContent = p.commentBefore || p.commentAfter || '';

        const lat = document.createElement('span');
        lat.className = 'plat';
        lat.textContent = chk ? (chk.alive ? `${chk.ms} ms` : msg(chk.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD')) : '';

        row.append(dot, addr, note, lat);
        row.addEventListener('click', () => selectProxy(p));
        box.append(row);
    });
}

function updateProxyRow(p) {
    const row = $(`#plist .prow[data-key="${CSS.escape(pkey(p))}"]`);
    if (!row) return;
    const chk = state.checks[pkey(p)];
    const dot = row.querySelector('.pdot');
    dot.classList.toggle('alive', !!(chk && chk.alive));
    dot.classList.toggle('dead', !!(chk && !chk.alive));
    row.querySelector('.plat').textContent = chk
        ? (chk.alive ? `${chk.ms} ms` : msg(chk.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD'))
        : '';
}

async function selectProxy(p) {
    await send({action: 'set_proxy', data: {ip: p.ip, port: p.port, user: p.user, pass: p.pass}});
    state.current = {ip: p.ip, port: p.port, user: p.user, pass: p.pass};
    renderStatus();
    renderProxyRows();
    // SW stored proxy_current into the profile — refresh the local copy
    const st = await chrome.storage.local.get('profiles');
    state.profiles = st.profiles || state.profiles;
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
    renderStatus(`↗ ${msg('CHECKING')}`);
    const res = await send({action: 'check_current'});
    if (!res) return;
    const label = res.alive
        ? `${msg('RES_ONLINE')} · ${res.ms} ms`
        : msg(res.code === 'timeout' ? 'RES_TIMEOUT' : 'RES_DEAD');
    renderStatus(`↗ ${label}`);
}


/* ---------------- import ---------------- */

function renderImportBox() {
    const text = state.list.flatMap(p => [
        ...(p.commentBefore ? [`# ${p.commentBefore}`] : []),
        `${p.user && p.pass ? `${p.user}:${p.pass}@` : ''}${p.ip}:${p.port}` + (p.commentAfter ? ` # ${p.commentAfter}` : ''),
    ]).join('\n');
    $('#import_proxy').value = text;
}

async function saveImport() {
    const res = await send({action: 'save_proxylist', data: $('#import_proxy').value.trim()});
    if (!res) return;
    await loadList();
    toast(`${res.saved} ${msg('SAVED')}`);
}

function loadList() {
    const list = readJSON(prof().proxy_list, []);
    state.list = Array.isArray(list) ? list : [];
    renderProxyRows();
    renderImportBox();
}


/* ---------------- rules ---------------- */

function rulesKey() {
    return state.mode === 'white' ? 'rules_white' : 'rules_black';
}

function renderRules() {
    state.mode = prof().rules_mode === 'white' ? 'white' : 'black';
    $('#mode-switch').classList.toggle('white', state.mode === 'white');
    document.querySelectorAll('.mode-opt').forEach(b =>
        b.classList.toggle('active', b.dataset.mode === state.mode));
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

async function powerToggle() {
    if (state.current) {
        await send({action: 'disable_proxy'});
        state.current = null;
        renderStatus();
        renderProxyRows();
    } else if (state.list.length) {
        await selectProxy(state.list[0]);
    }
}


document.addEventListener('DOMContentLoaded', async () => {
    i18n();

    $('#tabs').addEventListener('click', e => {
        const b = e.target.closest('.tab');
        if (b) showTab(b.dataset.tab);
    });

    $('#btn-power').addEventListener('click', powerToggle);
    $('#btn-check').addEventListener('click', checkCurrent);
    $('#btn-check-all').addEventListener('click', e => {
        e.preventDefault();
        checkAll();
    });

    $('#btn-import-toggle').addEventListener('click', e => {
        e.preventDefault();
        const box = $('#import-box');
        box.hidden = !box.hidden;
    });
    $('#btn-save-list').addEventListener('click', saveImport);

    $('#mode-switch').addEventListener('click', e => {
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

    bindSettings();

    await loadProfiles();
    loadProfileData();
    await Promise.all([loadDomains(), refreshCurrent()]);

    document.body.style.display = '';
});
