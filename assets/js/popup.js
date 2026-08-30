/* dreamProxy — popup (vanilla JS, no frameworks) */

const $ = s => document.querySelector(s);

const state = {
    list: [],
    current: null,
    mode: 'black',
    checks: {},      // "ip:port" -> {alive, ms, code}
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
    await refreshCurrent();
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

async function loadList() {
    const {proxy_list = '[]'} = await chrome.storage.local.get('proxy_list');
    state.list = readJSON(proxy_list, []);
    if (!Array.isArray(state.list)) state.list = [];
    renderProxyRows();
    renderImportBox();
}


/* ---------------- rules ---------------- */

function rulesKey() {
    return state.mode === 'white' ? 'rules_white' : 'rules_black';
}

function renderRules() {
    $('#mode-switch').classList.toggle('white', state.mode === 'white');
    document.querySelectorAll('.mode-opt').forEach(b =>
        b.classList.toggle('active', b.dataset.mode === state.mode));
    $('#rules').value = state.rulesRaw;
    updateRulesCount();
}

async function loadRules() {
    const {rules_mode = 'black', rules_black = '', rules_white = ''} =
        await chrome.storage.local.get(['rules_mode', 'rules_black', 'rules_white']);
    state.mode = rules_mode === 'white' ? 'white' : 'black';
    state.rulesRaw = state.mode === 'white' ? rules_white : rules_black;
    renderRules();
}

async function updateRulesCount() {
    const res = await send({action: 'count_rules', data: $('#rules').value});
    $('#rules-count').textContent = res ? msg('RULES_COUNT', [String(res.count)]) : '';
}

async function saveRules(raw) {
    await chrome.storage.local.set({[rulesKey()]: raw});
    state.rulesRaw = raw;
    await updateRulesCount();
}

async function appendRules(lines, targetMode) {
    const key = targetMode === 'white' ? 'rules_white' : 'rules_black';
    const stored = await chrome.storage.local.get(key);
    const existing = new Set(String(stored[key] || '').split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean));
    const fresh = lines.filter(l => l && !existing.has(l.trim().toLowerCase()));
    if (!fresh.length) return 0;
    const next = (stored[key] ? stored[key].trimEnd() + '\n' : '') + fresh.join('\n');
    await chrome.storage.local.set({[key]: next});
    if (targetMode === state.mode) {
        state.rulesRaw = next;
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

const OPTION_KEYS = ['reload_current_tab', 'reload_other_tabs', 'remove_cookies', 'remove_cache', 'proxy_local'];

async function loadSettings() {
    const stored = await chrome.storage.local.get(OPTION_KEYS);
    OPTION_KEYS.forEach(key => {
        $('#' + key).checked = !!stored[key];
        $('#' + key).addEventListener('change', function () {
            chrome.storage.local.set({[this.id]: this.checked});
        });
    });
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
    // keep unsaved edits: store them before flipping
    const val = $('#rules').value.trimEnd();
    if (val !== state.rulesRaw.trimEnd()) await saveRules(val);
    state.mode = mode;
    await chrome.storage.local.set({rules_mode: mode});
    await loadRules();
}

async function powerToggle() {
    if (state.current) {
        await send({action: 'disable_proxy'});
        await refreshCurrent();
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
    $('#btn-save-rules').addEventListener('click', async () => {
        await saveRules($('#rules').value.trimEnd());
        toast(msg('SAVED'));
    });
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

    await Promise.all([loadList(), loadRules(), loadDomains(), loadSettings()]);
    await refreshCurrent();

    document.body.style.display = '';
});
