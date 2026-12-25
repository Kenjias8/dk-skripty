// ==UserScript==
// @name         DK – Auto označení příchozích útoků
// @namespace    http://tampermonkey.net/
// @version      5.22
// @description  Na stránce Přehledy → Příchozí odhadne typ jednotky u příchozích útoků a ukáže odznak. Příchozí podpory nechává být (neoznačuje je ani nepočítá mezi útoky); když podpora dopadne mezi útoky vlaku šlechty, označí vlak jako chycený a u slabé podpory napíše MÁLO JEDNOTEK (i na stránce Informace o vesnici). U napadených vesnic ukáže, kolik obranných jednotek v nich stojí a jestli tam je paladin. Útoky ze stejné nepřátelské vesnice obarví stejnou barvou a ukáže přehled útočících vesnic. Hlasitý alarm při ochraně proti botům nebo odhlášení. Odznaky se ukládají podle ID příkazu (přežijí reload i půlnoc). Obnovuje jen stránku příchozích, a jen když na PC zrovna nepracuješ. Ve hře sám nic nemění; jen na tvé kliknutí na „✏️ Označit podle skriptu“ přejmenuje zaškrtnuté útoky podle odznaku.
// @match        https://*.divokekmeny.cz/game.php*
// @match        https://*.tribalwars.net/game.php*
// @run-at       document-end
// @grant        none
// ==/UserScript==
//
// Jeden soubor pro obojí:
//  • Tampermonkey – běží sám na stránce Přehledy → Příchozí.
//  • Rychlá volba (i v mobilní aplikaci) – na stránce Příchozí klikni na skript:
//      javascript:$.getScript('https://kenjias8.github.io/dk-skripty/oznaceni.js');void(0);
//    Běží, dokud stránku neopustíš nebo neobnovíš (tabulku si obnovuje sám, bez přenačtení stránky).

(function () {
    'use strict';

    const VERSION = '5.22';
    const FROM_TM = typeof GM_info !== 'undefined';   // spuštěno z Tampermonkey (jinak z rychlé volby)
    const say = (t) => { try { if (window.UI && typeof window.UI.InfoMessage === 'function') window.UI.InfoMessage(t, 3000); } catch (e) { /* nic */ } };
    // druhé spuštění na stejné stránce (dvojí kliknutí v rychlé volbě, nebo rychlá volba + Tampermonkey) nic nezdvojuje
    if (window.__dkOznaceni) { if (!FROM_TM) say('Označování útoků už na téhle stránce běží.'); return; }
    window.__dkOznaceni = { version: VERSION };

    // ============================================================
    //  NASTAVENÍ
    // ============================================================
    const REFRESH_INTERVAL_MS = 60 * 1000;   // jak často obnovit stránku příchozích
    const IDLE_BEFORE_REFRESH_MS = 30 * 1000; // neobnovovat, pokud jsi posledních 30 s hýbal myší / psal
    const STORE_KEY = 'dk_attack_badges_v6';  // localStorage – přežije i zavření záložky
    const OLD_STORE_KEY = 'dk_attack_badges_v5'; // starší verze počítala se zaokrouhlenou vzdáleností – její odhady se nepřebírají
    const STORE_TTL_MS = 4 * 24 * 3600 * 1000; // staré záznamy po 4 dnech smazat
    const SLACK_MS = 2000;                    // tolerance zaokrouhlení času letu
    // útok viděný do této doby od odeslání = spolehlivý odhad (interval refreshe + rezerva)
    const FRESH_WINDOW_MS = REFRESH_INTERVAL_MS + 30 * 1000;

    // ============================================================
    //  JEDNOTKY
    // ============================================================
    // výchozí rychlosti (min/pole, svět rychlosti 1) – přepíšou se z API světa
    const UNIT_SPEEDS = {
        spear: 18, sword: 22, axe: 18, archer: 18, spy: 9,
        light: 10, marcher: 10, heavy: 11, ram: 30, catapult: 30,
        knight: 10, snob: 35,
    };

    const UNIT_NAMES = {
        spy: '🔍 Špeh',
        light: '⚡ LK', marcher: '🏹 Luk. na koni', knight: '🛡️ Paladin',
        heavy: '🐴 TK',
        spear: '🗡️ Kopiník', axe: '🪓 Sekera', archer: '🏹 Lučištník',
        sword: '⚔️ Meč',
        ram: '🐏 Beranidlo', catapult: '💣 Katapult',
        snob: '👑 Šlechtic',
    };

    // jak skupinu jednotek se stejnou rychlostí pojmenovat na odznaku
    // (podle rychlosti se nedají rozlišit – bere se ta nejtypičtější pro útok)
    const GROUP_LABEL_PRIORITY = ['snob', 'ram', 'catapult', 'sword', 'axe', 'spear', 'archer', 'heavy', 'light', 'marcher', 'knight', 'spy'];

    // ikonky, které hra u příkazu ukazuje (když je příkaz pojmenovaný / označený)
    const SRC_MAP = [
        ['spy', 'spy'], ['sword', 'sword'], ['axe', 'axe'], ['light', 'light'],
        ['heavy', 'heavy'], ['ram', 'ram'], ['catapult', 'catapult'], ['snob', 'snob'],
        ['knight', 'knight'], ['marcher', 'marcher'], ['archer', 'archer'], ['spear', 'spear'],
    ];

    // text v názvu příkazu (když si ho někdo přejmenoval)
    const TEXT_MAP = [
        ['špeh', 'spy'], ['meč', 'sword'], ['šermíř', 'sword'],
        ['sekera', 'axe'], ['sekerník', 'axe'],
        ['lehká', 'light'], ['lk', 'light'], ['těžká', 'heavy'], ['tk', 'heavy'],
        ['beranidlo', 'ram'], ['katapult', 'catapult'],
        ['šlechtic', 'snob'], ['dědek', 'snob'], ['paladin', 'knight'],
        ['lučištník', 'archer'], ['kopiník', 'spear'],
    ];

    let speedsLoaded = false;
    let speedsFailed = false;   // rychlosti se nepodařilo zjistit – odhad jen orientačně a neukládá se
    // rychlosti jednotek světa si pamatujeme – při dalším otevření stránky jsou hned k dispozici
    // (dřív se první odznak spočítal s výchozími rychlostmi, neuložil se a po návratu na stránku vyšel jinak)
    const SPEEDS_KEY = 'dk_unit_speeds_' + ((window.game_data && window.game_data.world) || location.host);
    try {
        const c = JSON.parse(localStorage.getItem(SPEEDS_KEY) || 'null');
        if (c && c.speeds && Date.now() - c.at < 7 * 24 * 3600e3) { Object.assign(UNIT_SPEEDS, c.speeds); speedsLoaded = true; }
    } catch (e) { /* nic */ }

    function loadUnitSpeeds() {
        const apply = (speeds) => {
            Object.assign(UNIT_SPEEDS, speeds);
            speedsLoaded = true;
            try { localStorage.setItem(SPEEDS_KEY, JSON.stringify({ at: Date.now(), speeds })); } catch (e) { /* nic */ }
        };
        return fetch('/interface.php?func=get_unit_info', { credentials: 'same-origin' })
            .then(r => r.ok ? r.text() : Promise.reject(r.status))
            .then(txt => {
                const xml = new DOMParser().parseFromString(txt, 'text/xml');
                const speeds = {};
                xml.querySelectorAll('config > *').forEach(unit => {
                    const s = unit.querySelector('speed');
                    if (s && unit.tagName in UNIT_NAMES) speeds[unit.tagName] = parseFloat(s.textContent);
                });
                if (!Object.keys(speeds).length) throw new Error('prázdné');
                apply(speeds);
            })
            .catch(() =>
                // záloha: rychlost světa a jednotek z nastavení světa
                fetch('/interface.php?func=get_config', { credentials: 'same-origin' })
                    .then(r => r.ok ? r.text() : Promise.reject(r.status))
                    .then(txt => {
                        const xml = new DOMParser().parseFromString(txt, 'text/xml');
                        const sp = parseFloat((xml.querySelector('config > speed') || {}).textContent);
                        const us = parseFloat((xml.querySelector('config > unit_speed') || {}).textContent);
                        if (!(sp > 0) || !(us > 0)) throw new Error('bez rychlosti');
                        const BASE = { spear: 18, sword: 22, axe: 18, archer: 18, spy: 9, light: 10, marcher: 10, heavy: 11, ram: 30, catapult: 30, knight: 10, snob: 35 };
                        const speeds = {};
                        for (const [u, m] of Object.entries(BASE)) speeds[u] = m / (sp * us);
                        apply(speeds);
                    })
                    .catch(() => { speedsFailed = true; console.warn('DK-Označení: nepodařilo se načíst rychlosti jednotek – odhady jsou jen orientační a neukládají se'); }));
    }

    // skupiny jednotek se stejnou rychlostí, seřazené od nejrychlejší
    function speedGroups() {
        const map = new Map();
        for (const unit in UNIT_SPEEDS) {
            const key = Math.round(UNIT_SPEEDS[unit] * 1000) / 1000;
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(unit);
        }
        return [...map.entries()]
            .map(([speed, units]) => ({
                speed,
                units,
                main: GROUP_LABEL_PRIORITY.find(u => units.includes(u)) || units[0],
            }))
            .sort((a, b) => a.speed - b.speed);
    }

    // ============================================================
    //  PARSOVÁNÍ TABULKY
    // ============================================================
    // "0:12:34", "27:13:05" nebo "1:03:13:05" -> ms
    function parseDurationMs(str) {
        const m = /(\d+(?::\d{2}){2,3})/.exec(str || '');
        if (!m) return null;
        const p = m[1].split(':').map(Number);
        const s = p.length === 4
            ? p[0] * 86400 + p[1] * 3600 + p[2] * 60 + p[3]
            : p[0] * 3600 + p[1] * 60 + p[2];
        return s * 1000;
    }

    // najde sloupce podle hlavičky (různé účty mají různé sloupce – checkbox apod.)
    function findColumns(table) {
        const cols = { dist: -1, remaining: -1, origin: -1, target: -1, player: -1, arrival: -1 };
        const headerRow = table.querySelector('tr');
        if (headerRow) {
            [...headerRow.cells].forEach((th, i) => {
                const t = th.textContent.trim().toLowerCase();
                if (t.startsWith('vzdálenost') || t.startsWith('distance')) cols.dist = i;
                else if (t.startsWith('příchod za') || t.startsWith('dorazí za') || t === 'příchod v' || t.startsWith('arrives in') || t.startsWith('arrival in')) cols.remaining = i;
                else if (t === 'příchod' || t.startsWith('arrival')) cols.arrival = i;
                else if (t.startsWith('původ') || t.startsWith('origin')) cols.origin = i;
                else if (t.startsWith('cíl') || t.startsWith('destination')) cols.target = i;
                else if (t.startsWith('hráč') || t.startsWith('player')) cols.player = i;
            });
        }
        // záloha na původní pozice
        if (cols.dist < 0) cols.dist = 4;
        if (cols.remaining < 0) cols.remaining = 6;
        return cols;
    }

    // unikátní a stálé ID příkazu (nemění se přes půlnoc jako text "dnes/zítra")
    function getCommandId(row) {
        const a = row.querySelector('a[href*="info_command"], a[href*="screen=info_command"]');
        if (a) {
            const m = /[?&]id=(\d+)/.exec(a.getAttribute('href'));
            if (m) return 'c' + m[1];
        }
        const q = row.querySelector('[data-id]');
        if (q && q.getAttribute('data-id')) return 'd' + q.getAttribute('data-id');
        return null;
    }

    // Příchozí PODPORA (ne útok): podle typu příkazu, jinak podle ikonky, jinak podle výchozího názvu „Podpora“.
    // Podpory se neoznačují, nebarví a nepočítají mezi útoky.
    function isSupport(row) {
        const typed = row.querySelector('[data-command-type]');
        if (typed) return /support/i.test(typed.getAttribute('data-command-type') || '');
        const cell = row.cells && row.cells[0];
        if (!cell) return false;
        const icons = [...cell.querySelectorAll('img')].map(i => (i.getAttribute('src') || '').toLowerCase()).filter(x => x.includes('/command/'));
        if (icons.some(x => x.includes('support'))) return true;
        if (icons.some(x => x.includes('attack'))) return false;
        const label = ((cell.querySelector('.quickedit-label') || cell).textContent || '').trim().toLowerCase();
        return /^(podpora|support)(\s|$)/.test(label);
    }

    function detectFromGame(cell) {
        for (const img of cell.querySelectorAll('img')) {
            const src = (img.src || '').toLowerCase();
            if (!src.includes('unit/tiny/')) continue;
            for (const [needle, unit] of SRC_MAP) {
                if (src.includes('/' + needle + '.') || src.includes('/' + needle + '_')) return unit;
            }
        }
        const text = cell.textContent.trim().toLowerCase();
        for (const [needle, unit] of TEXT_MAP) {
            // krátké zkratky (lk, tk) jen jako samostatné slovo
            const re = needle.length <= 2 ? new RegExp('(^|[^a-zá-ž])' + needle + '([^a-zá-ž]|$)') : null;
            if (re ? re.test(text) : text.includes(needle)) return unit;
        }
        return null;
    }

    // ============================================================
    //  ODHAD JEDNOTKY Z ČASU
    // ============================================================
    // remaining = kolik zbývá do dopadu ve chvíli, kdy útok skript POPRVÉ uviděl.
    // Celková doba letu je >= remaining, takže vyhovují jen jednotky dost pomalé.
    // Nejrychlejší z nich je odhad. Když je to šlechtic, je to jisté.
    // přesná vzdálenost z cílové a původní vesnice v řádku (null, když souřadnice nejsou)
    function exactDistance(row, cols) {
        let oi = cols.origin, ti = cols.target;
        if (oi < 0 || ti < 0) {
            const withCoords = [...row.cells].map((c, i) => (coordRe.test(c.textContent) ? i : -1)).filter(i => i >= 0);
            if (withCoords.length >= 2) { ti = withCoords[0]; oi = withCoords[1]; }
        }
        const a = rowCoords(row.cells[oi]), b = rowCoords(row.cells[ti]);
        if (!a || !b) return null;
        const [ax, ay] = a.split('|').map(Number), [bx, by] = b.split('|').map(Number);
        return Math.hypot(ax - bx, ay - by);
    }

    // tol = nejistota vzdálenosti v polích (jen když ji známe jen zaokrouhlenou z tabulky)
    function estimate(distance, remainingMs, tol) {
        const groups = speedGroups();
        const possible = groups.filter(g => g.speed * (distance + (tol || 0)) * 60000 >= remainingMs - SLACK_MS);
        if (!possible.length) return { unit: null, text: '❓ Neznámý', est: true };

        const fastest = possible[0];
        const travel = fastest.speed * distance * 60000;
        const label = UNIT_NAMES[fastest.main];

        if (possible.length === 1) {
            // pomalejší jednotka už neexistuje -> jisté (typicky šlechtic)
            return { unit: fastest.main, text: label, est: false };
        }
        if (travel - remainingMs <= FRESH_WINDOW_MS) {
            // útok jsme viděli brzy po odeslání -> spolehlivý odhad
            return { unit: fastest.main, text: label, est: true };
        }
        // viděli jsme ho pozdě -> víme jen "tohle nebo pomalejší"
        return { unit: fastest.main, text: '≥ ' + label, est: true };
    }

    // ============================================================
    //  ÚLOŽIŠTĚ
    // ============================================================
    function loadStore() {
        try {
            const raw = localStorage.getItem(STORE_KEY);
            if (raw) return JSON.parse(raw);
            // přechod z v5: převzít jen to, co ukázala hra; odhady spočítat znovu (přesně)
            const old = JSON.parse(localStorage.getItem(OLD_STORE_KEY) || '{}');
            const st = {};
            for (const [k, v] of Object.entries(old)) if (v && v.src === 'game') st[k] = v;
            return st;
        } catch (e) { return {}; }
    }
    function saveStore(store) {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) { /* nic */ }
    }
    function pruneStore(store) {
        const now = Date.now();
        for (const k in store) if (!store[k].at || now - store[k].at > STORE_TTL_MS) delete store[k];
    }

    // ============================================================
    //  ODZNAKY
    // ============================================================
    function addBadge(cell, info) {
        if (cell.querySelector('.dk-badge')) return;
        const badge = document.createElement('span');
        badge.className = 'dk-badge';
        badge.textContent = (info.est ? '~' : '') + info.text;
        badge.title = (info.src === 'game' ? 'Podle hry'
            : info.text.startsWith('≥') ? 'Útok byl zachycen pozdě – je to tahle jednotka nebo pomalejší'
            : info.est ? 'Odhad podle doby letu' : 'Jisté – pomalejší jednotka neexistuje') +
            (info.rem ? `\nPoprvé viděn ${Math.floor(info.rem / 3600000)}:${String(Math.floor(info.rem / 60000) % 60).padStart(2, '0')}:${String(Math.floor(info.rem / 1000) % 60).padStart(2, '0')} před dopadem, vzdálenost ${String(info.dist).replace('.', ',')} pole` : '');
        const strong = !info.est;
        badge.style.cssText =
            'display:inline-block;color:#FFD700;font-size:11px;font-weight:bold;' +
            'padding:2px 6px;border-radius:3px;margin-left:4px;vertical-align:middle;white-space:nowrap;' +
            'background:' + (strong ? '#5a0000' : '#3a3a00') + ';' +
            'border:1px solid ' + (strong ? '#8B0000' : '#888800') + ';';
        badge.dataset.label = plainLabel(info.text);
        cell.appendChild(badge);
    }

    // text odznaku bez emoji a vlnovky – takhle se útok přejmenuje ve hře („Šlechtic“, „≥ LK“)
    function plainLabel(text) {
        const t = String(text || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/~/g, '').replace(/\s+/g, ' ').trim();
        return /neznámý/i.test(t) ? '' : t;
    }

    // ============================================================
    //  ✏️ OZNAČIT PODLE SKRIPTU – přejmenuje ZAŠKRTNUTÉ útoky na text odznaku (jen na tvé kliknutí)
    // ============================================================
    let labeling = false;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    async function waitFor(fn, ms) {
        const end = Date.now() + ms;
        while (Date.now() < end) { const v = fn(); if (v) return v; await wait(50); }
        return fn();
    }
    // přejmenování přes herní „tužku“ (stejně, jako když to uděláš ručně)
    async function renameRow(row, text) {
        const qe = row.querySelector('.quickedit');
        const icon = qe && qe.querySelector('.rename-icon, a[class*="rename"]');
        if (!icon) return 'no-icon';
        icon.click();
        const inp = await waitFor(() => qe.querySelector('.quickedit-edit input[type="text"], input[type="text"]'), 2500);
        if (!inp) return 'no-input';
        inp.value = text;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        const btn = qe.querySelector('.quickedit-edit input[type="button"], .quickedit-edit input[type="submit"], .quickedit-edit button, .quickedit-edit .btn');
        if (btn) btn.click();
        else ['keydown', 'keypress', 'keyup'].forEach(t => inp.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', keyCode: 13, which: 13, bubbles: true })));
        const done = await waitFor(() => !qe.querySelector('.quickedit-edit input[type="text"]') || null, 4000);
        return done ? 'ok' : 'timeout';
    }
    async function labelChecked(btn) {
        if (labeling) return;
        const table = document.getElementById('incomings_table');
        if (!table) return;
        const rows = [...table.querySelectorAll('tr')].filter(r => !r.querySelector('th') && r.querySelector('.dk-badge'));
        let sel = rows.filter(r => { const cb = r.querySelector('input[type="checkbox"]'); return cb && cb.checked; });
        const todo = sel.map(r => ({ row: r, text: r.querySelector('.dk-badge').dataset.label || '' }))
            .filter(x => x.text && ((x.row.querySelector('.quickedit-label') || {}).textContent || '').trim() !== x.text);
        if (!sel.length) { btn.textContent = '✏️ Nejdřív zaškrtni útoky'; setTimeout(() => { btn.textContent = BTN_TXT; }, 2500); return; }
        if (!todo.length) { btn.textContent = '✏️ Už jsou označené'; setTimeout(() => { btn.textContent = BTN_TXT; }, 2500); return; }
        labeling = true;
        nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;   // během přejmenování neobnovovat
        let ok = 0, bad = 0;
        for (let i = 0; i < todo.length; i++) {
            btn.textContent = `✏️ ${i + 1}/${todo.length}…`;
            nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
            const r = await renameRow(todo[i].row, todo[i].text);
            if (r === 'ok') ok++; else { bad++; console.warn('DK-Označení: přejmenování se nepovedlo (' + r + ')', todo[i].row); }
            await wait(350 + Math.random() * 250);
        }
        labeling = false;
        btn.textContent = bad ? `✏️ Hotovo ${ok}, nepovedlo se ${bad}` : `✏️ Označeno ${ok}`;
        setTimeout(() => { if (btn.isConnected) btn.textContent = BTN_TXT; }, 4000);
    }
    const BTN_TXT = '✏️ Označit podle skriptu';
    function ensureLabelButton() {
        const table = document.getElementById('incomings_table');
        if (!table || document.getElementById('dk-labelbtn')) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'dk-labelbtn';
        btn.className = 'btn';
        btn.textContent = BTN_TXT;
        btn.title = 'Zaškrtnuté útoky přejmenuje ve hře na text odznaku skriptu (Šlechtic, Beranidlo, ≥ LK…)';
        btn.style.marginLeft = '4px';
        btn.addEventListener('click', (e) => { e.preventDefault(); labelChecked(btn); });
        // vedle herního tlačítka „Označení“
        const game = [...document.querySelectorAll('input[type="submit"], input[type="button"], button')]
            .find(b => b !== btn && /^označení$/i.test(String(b.value || b.textContent || '').trim()));
        if (game && game.parentNode) game.parentNode.insertBefore(btn, game.nextSibling);
        else table.parentNode.insertBefore(btn, table.nextSibling);
    }

    // ============================================================
    //  BARVY PODLE ÚTOČÍCÍ VESNICE
    // ============================================================
    // 24 dobře rozlišitelných barev; vesnice si drží „svou“ barvu podle souřadnic (stejná i po obnovení),
    // při kolizi dostane nejbližší volnou
    const ORIGIN_HUES = [0, 210, 120, 45, 280, 170, 330, 90, 25, 240, 150, 300, 60, 190, 350, 105, 265, 15, 135, 225, 315, 75, 160, 35];
    const coordRe = /(\d{1,3})\|(\d{1,3})/;
    let focusOrigin = null;   // kliknutím vybraná útočící vesnice (ostatní řádky se ztlumí)

    function hashStr(s) {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return h >>> 0;
    }

    function rowCoords(cell) {
        const m = cell ? coordRe.exec(cell.textContent) : null;
        return m ? m[1] + '|' + m[2] : null;
    }

    const clearBg = (el) => { for (const p of ['background', 'background-color', 'background-image']) el.style.removeProperty(p); };

    // souřadnice vesnice, na které jsem ve hře přepnutý (z dat hry; záloha: řádky, které hra sama zvýrazňuje jako vybrané)
    function currentVillageCoord(table) {
        const v = (window.game_data && window.game_data.village) || {};
        const m = coordRe.exec(String(v.coord || (v.x != null && v.y != null ? v.x + '|' + v.y : '')));
        if (m) return m[1] + '|' + m[2];
        const cols = findColumns(table);
        const sel = table.querySelector('tr.selected');
        return sel && cols.target >= 0 ? rowCoords(sel.cells[cols.target]) : null;
    }

    function colorOrigins(table, cols) {
        // sloupec původu: z hlavičky, jinak druhá buňka se souřadnicemi v řádku (první je cíl)
        const rows = [...table.querySelectorAll('tr')].filter(r => !r.querySelector('th') && r.cells && r.cells.length > 2);
        const items = [];
        let supports = 0;
        for (const row of rows) {
            if (isSupport(row)) {
                // podpora: žádná barva ani ztlumení (a uklidit, kdyby ji obarvila starší verze)
                supports++;
                row.style.opacity = '';
                row.cells[0].style.boxShadow = '';
                row.querySelectorAll('.dk-origin').forEach(b => { if (b.parentNode) clearBg(b.parentNode); b.remove(); });
                continue;
            }
            let oi = cols.origin, ti = cols.target;
            if (oi < 0) {
                const withCoords = [...row.cells].map((c, i) => (coordRe.test(c.textContent) ? i : -1)).filter(i => i >= 0);
                if (withCoords.length >= 2) { ti = withCoords[0]; oi = withCoords[1]; }
            }
            const oc = row.cells[oi];
            const origin = rowCoords(oc);
            if (!origin) continue;
            const target = rowCoords(row.cells[ti]);
            const player = cols.player >= 0 && row.cells[cols.player] ? row.cells[cols.player].textContent.trim() : '';
            items.push({ row, oc, origin, target, player });
        }

        // souhrn podle útočící vesnice
        const by = new Map();
        for (const it of items) {
            if (!by.has(it.origin)) by.set(it.origin, { origin: it.origin, player: it.player, n: 0, targets: new Set(), rows: [] });
            const g = by.get(it.origin);
            g.n++; g.rows.push(it);
            if (it.target) g.targets.add(it.target);
        }
        const groups = [...by.values()].sort((a, b) => b.n - a.n || a.origin.localeCompare(b.origin));

        // barvy: jen vesnice, ze kterých jdou aspoň 2 útoky (jednotlivé zůstanou bez barvy)
        const used = new Set();
        for (const g of groups) {
            if (g.n < 2) { g.hue = null; continue; }
            let k = hashStr(g.origin) % ORIGIN_HUES.length;
            for (let i = 0; i < ORIGIN_HUES.length && used.has(k); i++) k = (k + 1) % ORIGIN_HUES.length;
            used.add(k);
            g.hue = ORIGIN_HUES[k];
        }

        // VESNICE, NA KTERÉ JSEM VE HŘE PŘEPNUTÝ: naplno (celá buňka původu) se vybarví jen útoky na ni
        // a útoky jejích útočníků na moje jiné vesnice – tak je vidět, kam ještě jde vesnice, která útočí sem.
        // Ostatní útoky mají jen malý odznak a proužek vlevo. Když se přepnutá vesnice nedá zjistit, vybarví se všechno.
        const cur = currentVillageCoord(table);
        const curOrigins = cur ? new Set(items.filter(it => it.target === cur).map(it => it.origin)) : null;
        const full = (it) => !cur || it.target === cur || curOrigins.has(it.origin) || focusOrigin === it.origin;   // kliknutá útočící vesnice se vybarví vždy

        // obarvit řádky
        for (const g of groups) {
            for (const it of g.rows) {
                const { row, oc } = it;
                const old = oc.querySelector('.dk-origin');
                if (old) old.remove();
                clearBg(oc);
                if (g.hue == null) {
                    row.cells[0].style.boxShadow = '';
                } else {
                    // !important: hra řádky přepnuté vesnice podbarvuje sama a jinak by barvu přebila
                    if (full(it)) oc.style.setProperty('background', `hsl(${g.hue},85%,78%)`, 'important');
                    row.cells[0].style.boxShadow = `inset 6px 0 0 hsl(${g.hue},80%,42%)`;
                    const b = document.createElement('span');
                    b.className = 'dk-origin';
                    b.textContent = `×${g.n}` + (g.targets.size > 1 ? ` → ${g.targets.size} ves.` : '');
                    b.title = `Z této vesnice jde ${g.n} útoků na ${g.targets.size} tvých vesnic`;
                    b.style.cssText = `display:inline-block;margin-left:4px;padding:0 4px;border-radius:3px;font-size:10px;font-weight:bold;` +
                        `white-space:nowrap;color:#fff;background:hsl(${g.hue},80%,35%)`;
                    oc.appendChild(b);
                }
                row.style.opacity = focusOrigin && focusOrigin !== g.origin ? '0.3' : '';
            }
        }
        renderOriginSummary(table, groups, items.length, supports, cur ? { coord: cur, n: items.filter(it => it.target === cur).length, also: items.filter(it => it.target !== cur && curOrigins.has(it.origin)).length } : null);
    }

    function renderOriginSummary(table, groups, total, supports, cur) {
        let box = document.getElementById('dk-origins');
        if (!box) {
            box = document.createElement('div');
            box.id = 'dk-origins';
            box.style.cssText = 'margin:6px 0;padding:6px 8px;background:#f4e4bc;border:1px solid #7d510f;border-radius:4px;font:12px Verdana,Arial,sans-serif;';
            table.parentNode.insertBefore(box, table);
        }
        const multi = groups.filter(g => g.n >= 2);
        if (!total && !supports) { box.style.display = 'none'; return; }
        box.style.display = '';
        const supTxt = supports ? ` · <span style="color:#1d5e1d">🛡️ podpor na cestě: <b>${supports}</b> (neoznačují se)</span>` : '';
        if (!total) { box.innerHTML = '<b>🎯 Žádné útoky</b>' + supTxt; return; }
        let h = `<b>🎯 Útoky přichází z ${groups.length} vesnic</b>` + supTxt +
            (multi.length ? ` · z ${multi.length} vesnic víc útoků (obarvené)` : ' · z každé vesnice jen 1 útok') +
            (focusOrigin ? ` · <a href="#" data-dkall>zobrazit vše</a>` : (multi.length ? ' · <span style="color:#6b5a3a">klikni na vesnici = ukázat jen její útoky</span>' : ''));
        if (cur && multi.length) {
            h += `<div style="margin-top:3px;color:#6b5a3a">` + (cur.n
                ? `Celé vybarvené jsou útoky na vesnici, na které jsi přepnutý (<b>${cur.coord}</b>)` + (cur.also ? ` a taky útoky jejích útočníků na jiné tvoje vesnice (${cur.also})` : '') + '. Ostatní mají jen malý odznak.'
                : `Na vesnici, na které jsi přepnutý (<b>${cur.coord}</b>), nejde žádný útok – celé vybarvení se ukáže po přepnutí na napadenou vesnici.`) + '</div>';
        }
        if (multi.length) {
            h += '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">' + multi.map(g =>
                `<span data-dkorigin="${g.origin}" title="${g.player ? g.player + ' · ' : ''}${g.n} útoků na ${g.targets.size} vesnic" style="cursor:pointer;padding:2px 6px;border-radius:3px;` +
                `background:hsl(${g.hue},85%,78%);border:2px solid ${focusOrigin === g.origin ? '#000' : `hsl(${g.hue},80%,42%)`};white-space:nowrap">` +
                `<b>${g.origin}</b>${g.player ? ' ' + g.player.replace(/</g, '&lt;') : ''} · <b>${g.n}×</b> → ${g.targets.size} ves.</span>`).join('') + '</div>';
        }
        box.innerHTML = h;
        box.querySelectorAll('[data-dkorigin]').forEach(el => {
            el.onclick = () => {
                focusOrigin = focusOrigin === el.dataset.dkorigin ? null : el.dataset.dkorigin;
                colorOrigins(table, findColumns(table));
            };
        });
        const all = box.querySelector('[data-dkall]');
        if (all) all.onclick = (e) => { e.preventDefault(); focusOrigin = null; colorOrigins(table, findColumns(table)); };
    }

    // chyba při označování nesmí zastavit obnovování ani alarm – jen se ukáže ve stavovém okénku
    let lastError = null;
    function safeProcess() {
        try { processAttacks(); ensureLabelButton(); lastError = null; }
        catch (e) {
            lastError = String((e && e.message) || e).slice(0, 80);
            console.error('DK-Označení: chyba při označování', e);
        }
    }

    // ============================================================
    //  CHYCENÝ VLAK – podpora, která dopadne mezi útoky vlny se šlechtou
    // ============================================================
    // Vlna = útoky na stejnou vesnici s rozestupem do SNIPE_WAVE_GAP_MS (čistič + vlak). Podpora, která do té vesnice
    // dopadne až PO prvním útoku vlny a PŘED některým šlechticem, toho šlechtice (a všechny další) „chytá“.
    const SNIPE_WAVE_GAP_MS = 30 * 1000;
    const SMALL_LIMIT = 750;      // „málo jednotek“: do 750 jednotek…
    const HEAVY_WEIGHT = 2.5;     // …těžká kavalerie se počítá 2,5× (300 TK = 750), špehové se nepočítají
    const UNITS_KEY = 'dk_cmd_units_v1';
    const DAY_MS = 86400000;

    // čas dopadu na milisekundy. Den se bere podle „Dorazí za“, text dnes/zítra/datum se nečte.
    function parseArrival(text, remMs, now) {
        const m = /(\d{1,2}):(\d{2}):(\d{2})(?::(\d{1,3}))?(?!\d)/.exec(text || '');
        if (!m) return null;
        const tod = ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + (m[4] ? +m[4] : 0);
        return Math.round((now + (remMs || 0) - tod) / DAY_MS) * DAY_MS + tod;
    }
    function arrivalCol(rows, cols) {
        if (cols.arrival >= 0) return cols.arrival;
        for (const row of rows) {
            const i = [...row.cells].findIndex((c, k) => k !== cols.remaining && /\d{1,2}:\d{2}:\d{2}/.test(c.textContent) && /\sv\s|today|tomorrow|\sat\s/i.test(c.textContent));
            if (i >= 0) return i;
        }
        return -1;
    }

    // jednotky v podpoře (hra je ukazuje u vlastních a sdílených příkazů) – načítají se jen u podpor, které chytají vlak
    let rerunAll = () => safeProcess();   // co překreslit po načtení jednotek (na stránce vesnice se přepíše)
    let unitCache = null;
    const unitPending = new Set();
    let unitChain = Promise.resolve();
    function loadUnitCache() {
        if (unitCache) return unitCache;
        try { unitCache = JSON.parse(localStorage.getItem(UNITS_KEY) || '{}') || {}; } catch (e) { unitCache = {}; }
        const now = Date.now();
        for (const k in unitCache) if (!unitCache[k] || !unitCache[k].at || now - unitCache[k].at > STORE_TTL_MS) delete unitCache[k];
        return unitCache;
    }
    function saveUnitCache() {
        const keep = {};
        for (const [k, v] of Object.entries(unitCache)) if (!v.err) keep[k] = v;
        try { localStorage.setItem(UNITS_KEY, JSON.stringify(keep)); } catch (e) { /* nic */ }
    }
    function fetchCommandUnits(id) {
        const parse = (d) => {
            d = d && (d.response || d);
            if (!d || d.no_authorization || !d.units) return { na: 1 };
            const u = {};
            for (const [k, v] of Object.entries(d.units)) {
                const n = Number(v && typeof v === 'object' ? v.count : v);
                if (n > 0) u[k] = n;
            }
            return { u };
        };
        return new Promise((resolve, reject) => {
            const TW = window.TribalWars;
            if (TW && typeof TW.get === 'function') {
                TW.get('info_command', { ajax: 'details', id }, d => resolve(parse(d)), () => reject(new Error('chyba')));
                return;
            }
            const vid = (window.game_data && window.game_data.village && window.game_data.village.id) || '';
            fetch(`/game.php?village=${vid}&screen=info_command&ajax=details&id=${id}`, { credentials: 'include', headers: { 'TribalWars-Ajax': '1', 'X-Requested-With': 'XMLHttpRequest' } })
                .then(r => r.text()).then(t => resolve(parse(JSON.parse(t)))).catch(reject);
        });
    }
    function requestUnits(id) {
        const cache = loadUnitCache();
        if (!id || cache[id] || unitPending.has(id)) return;
        unitPending.add(id);
        unitChain = unitChain.then(() => wait(250)).then(() => fetchCommandUnits(id))
            .then(res => { cache[id] = { ...res, at: Date.now() }; saveUnitCache(); },
                  () => { cache[id] = { err: 1, at: Date.now() }; })
            .then(() => { unitPending.delete(id); rerunAll(); });
    }
    // {total, weight} nebo null (jednotky nejsou vidět / ještě se načítají)
    function unitInfo(id) {
        const c = id && loadUnitCache()[id];
        if (!c || !c.u) return null;
        let total = 0, weight = 0;
        for (const [k, n] of Object.entries(c.u)) {
            if (k === 'spy') continue;
            total += n;
            weight += n * (k === 'heavy' ? HEAVY_WEIGHT : 1);
        }
        return { total, weight, heavy: c.u.heavy || 0 };
    }
    const fmtN = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

    // odznak u řádku (přepíše se jen při změně, ať se stránka zbytečně nepřekresluje)
    function setSnipe(row, spec) {
        const cell = row.cells[0];
        const old = cell.querySelector('.dk-snipe');
        const sig = spec ? JSON.stringify(spec) : '';
        if ((old ? old.dataset.sig : '') === sig) return;
        if (old) old.remove();
        if (!spec) return;
        const box = document.createElement('span');
        box.className = 'dk-snipe';
        box.dataset.sig = sig;
        box.title = spec.title || '';
        box.style.cssText = 'display:inline-block;margin-left:4px;white-space:nowrap;vertical-align:middle;font-size:11px';
        const chip = (text, css) => { const s = document.createElement(css.bold ? 'b' : 'span'); s.textContent = text; s.style.cssText = 'display:inline-block;padding:1px 5px;border-radius:3px;margin-right:3px;' + css.style; box.appendChild(s); };
        chip(spec.text, { style: `color:#fff;background:${spec.bg}` });
        if (spec.warn) chip(spec.warn, { bold: true, style: 'color:#fff;background:#c00000;font-weight:bold' });
        cell.appendChild(box);
    }

    // ============================================================
    //  BETON – kolik obrany je v napadené vesnici, jestli stačí na offky, paladin, hradby a vlajka
    // ============================================================
    // Jednotky: Nádvoří → Jednotky → tabulka „Obrana“ (vlastní jednotky + podpory, které ve vesnici stojí).
    // Hradby: z údajů hry o vesnici (game_data). Vlajka: z náhledu vesnice (okénko Vlajka).
    const DEF_UNITS = ['spear', 'sword', 'archer', 'heavy'];
    const DEF_SHORT = { spear: 'kopí', sword: 'meč', archer: 'luk', heavy: 'TK' };
    const DEF_POP = { spear: 1, sword: 1, archer: 1, heavy: 6 };   // obyvatelé (místo na statku) za 1 jednotku
    const DEF_PER_OFF_DEFAULT = 25000;  // kolik obyvatel obrany počítat na 1 offku (jde změnit kliknutím v rámečku)
    const DEF_PER_OFF_KEY = 'dk_def_per_off';
    const WALL_TARGET = 20;             // hradby, které mají ve vesnici být
    const DEF_TTL_MS = 3 * 60 * 1000;   // stav vesnice se načítá nejvýš jednou za 3 minuty
    const DEF_AUTO_MAX = 5;             // tolik napadených vesnic se načte samo; když jich je víc, až na kliknutí
    const DEF_SHOW_MAX = 12;
    const SUP_AUTO_MAX = 40;            // u tolika podpor na vesnici se jednotky načtou samy (po jedné, s odstupem)
    const defCache = new Map();         // id vesnice -> { at, total, rows, wall, flag } | { at, na } | { at, err }
    const defPending = new Set();
    let defChain = Promise.resolve();
    let defManual = false;
    // 5.22: obrana ve vesnicích se sama nenačítá – jen na kliknutí (jde přepnout zpět na „načítat samo“)
    const DEF_AUTO_KEY = 'dk_def_auto';
    const DEF_ONCE_MS = 90 * 1000;      // po kliknutí na „načíst“ se tak dlouho dotahují i jednotky podpor na cestě
    let defOnceUntil = 0;
    const defAutoOn = () => { try { return localStorage.getItem(DEF_AUTO_KEY) === '1'; } catch (e) { return false; } };
    const defAutoSet = (on) => { try { if (on) localStorage.setItem(DEF_AUTO_KEY, '1'); else localStorage.removeItem(DEF_AUTO_KEY); } catch (e) { /* nic */ } };

    function defPerOff() {
        let n = 0;
        try { n = parseInt(localStorage.getItem(DEF_PER_OFF_KEY), 10); } catch (e) { /* nic */ }
        return n > 0 ? n : DEF_PER_OFF_DEFAULT;
    }
    // "25k", "25 000", "30000", "1,5k" -> číslo (0 = nesmysl)
    function defParseAmount(s) {
        s = String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, '');
        const m = /^(\d+(?:[.,]\d+)?)(k|tis)?/.exec(s);
        if (!m) return 0;
        if (m[2]) return Math.round(parseFloat(m[1].replace(',', '.')) * 1000);
        return parseInt(s.replace(/[^\d]/g, ''), 10) || 0;
    }
    const defK = (n) => (n % 1000 === 0 ? (n / 1000) + 'k' : fmtN(n));
    const defOffWord = (n) => (n === 1 ? 'offka' : n >= 2 && n <= 4 ? 'offky' : 'offek');
    const DEF_CHIP_BAD = 'color:#fff;background:#c00000;padding:0 4px;border-radius:3px';
    const DEF_CHIP_OK = 'color:#fff;background:#1d6b1d;padding:0 4px;border-radius:3px';

    const defNum = (cell) => (cell ? (parseInt(cell.textContent.replace(/[^\d]/g, ''), 10) || 0) : 0);
    function defUnitFromSrc(src) {
        src = (src || '').toLowerCase();
        const m = /\/unit_([a-z]+)[@._]/.exec(src) || /\/unit\/(?:tiny\/|big\/)?([a-z]+)[@._]/.exec(src);
        return m && UNIT_NAMES[m[1]] ? m[1] : null;
    }
    // buňky řádku podle skutečného sloupce (sloučené buňky – colspan – zabírají víc sloupců)
    function defCols(tr) {
        const out = [];
        let k = 0;
        for (const c of tr.cells) { const span = Math.max(1, parseInt(c.getAttribute('colspan'), 10) || 1); out.push({ cell: c, from: k, span }); k += span; }
        out.width = k;
        return out;
    }
    // buňka přesně na daném sloupci; sloučená buňka přes víc sloupců se nebere (není to číslo jedné jednotky)
    function defCellAt(cols, idx) { const c = cols.find(x => idx >= x.from && idx < x.from + x.span); return c && c.span === 1 ? c.cell : null; }
    function defFindUnitHeader(table) {
        for (const row of table.rows) {
            const cols = [];
            for (const c of defCols(row)) {
                const img = c.cell.querySelector('img');
                const u = img && defUnitFromSrc(img.getAttribute('src') || img.src);
                if (u) cols.push({ idx: c.from, unit: u });
            }
            if (cols.length >= 3) return { row, cols, width: defCols(row).width };
        }
        return null;
    }
    // Nádvoří → Jednotky → tabulka „Obrana“: řádek „Z této vesnice“ + řádky podpor (obyčejné buňky), pod nimi součty (záhlavové buňky).
    function parsePlaceDefense(doc) {
        let table = doc.querySelector('#units_home');
        if (!table) {
            for (const h of doc.querySelectorAll('h2, h3, h4')) {
                if (h.textContent.trim() === 'Obrana') {
                    let el = h.nextElementSibling;
                    while (el && el.tagName !== 'TABLE' && !el.querySelector('table')) el = el.nextElementSibling;
                    if (el) table = el.tagName === 'TABLE' ? el : el.querySelector('table');
                    break;
                }
            }
        }
        if (!table) return null;
        const h = defFindUnitHeader(table);
        if (!h) return null;
        const readRow = (tr) => {
            const cols = defCols(tr), t = {};
            let any = false;
            for (const c of h.cols) { const n = defNum(defCellAt(cols, c.idx)); if (n) { t[c.unit] = n; any = true; } }
            return any ? t : null;
        };
        const total = {};
        let rows = 0, sum = null;
        for (const tr of table.rows) {
            if (tr === h.row) continue;
            const t = readRow(tr);
            if (!t) continue;
            // řádky se součtem (záhlavové buňky nebo nadpis „Celkem“) se nesčítají – poslední z nich je celkový součet
            if (tr.querySelector('th') || /^\s*(celkem|součet|dohromady)/i.test(tr.textContent)) { sum = t; continue; }
            for (const [u, n] of Object.entries(t)) total[u] = (total[u] || 0) + n;
            rows++;
        }
        if (rows) {
            // kontrola proti součtu, který ukazuje hra (když je na stránce)
            const same = !sum || [...new Set([...Object.keys(total), ...Object.keys(sum)])].every(u => (total[u] || 0) === (sum[u] || 0));
            return { total, rows, from: 'nádvoří', check: sum ? (same ? 'sedí se součtem hry' : 'NESEDÍ se součtem hry') : 'bez součtu' };
        }
        if (sum) return { total: sum, rows: 1, from: 'nádvoří (součet)' };
        return { total, rows: 0, from: 'nádvoří', empty: true };
    }
    // jednotky ve vesnici z náhledu vesnice (okénko Jednotky): { spear: 120, … } nebo null, když tam okénko není
    function parseOverviewUnits(doc) {
        const total = {};
        let any = false;
        const box = doc.querySelector('#show_units') || doc;
        for (const el of box.querySelectorAll('[data-count]')) {
            const u = el.getAttribute('data-count');
            if (!UNIT_NAMES[u]) continue;
            const n = parseInt((el.textContent || '').replace(/[^\d]/g, ''), 10) || 0;
            if (n) total[u] = Math.max(total[u] || 0, n);   // stejné číslo bývá na stránce dvakrát – nesčítat
            any = true;
        }
        if (!any) {   // starší zápis: obrázek jednotky a vedle něj tučně počet
            for (const img of box.querySelectorAll('#show_units img')) {
                const u = defUnitFromSrc(img.getAttribute('src') || '');
                const cell = img.closest('td, li, div');
                const b = cell && cell.querySelector('strong, b');
                const n = b ? parseInt(b.textContent.replace(/[^\d]/g, ''), 10) || 0 : 0;
                if (u && n) { total[u] = (total[u] || 0) + n; any = true; }
            }
        }
        return any ? total : null;
    }
    // úroveň hradeb z údajů hry o vesnici ("buildings":{…,"wall":"20"}); null = nenašlo se
    function parseWall(html) {
        const m = /"buildings":\{[^}]*?"wall":"?(\d+)/.exec(html || '');
        return m ? +m[1] : null;
    }
    // vlajka z náhledu vesnice (okénko Vlajka):
    //   null = okénko se nenašlo (nevím) · { none:1 } = bez vlajky · { def:true/false, text } = přiřazená vlajka
    // Náhled bez okénka Vlajka: vlajka bývá mezi efekty vesnice (okénko Efekty).
    //   našla se → { def, text } · okénko Efekty je, vlajka v něm ne a hra vlajky má (odkaz na obrazovku vlajek) → bez vlajky · jinak nevím
    function parseFlagFromEffects(doc) {
        const box = doc.querySelector('#show_effects');
        if (!box) return null;
        const items = [...box.querySelectorAll('tr, li, .effect, .village_overview_effect')].filter(e => !e.querySelector('tr, li'));
        const isFlag = (e) => /vlajk/i.test(e.textContent + ' ' + [...e.querySelectorAll('*')].map(x => (x.getAttribute('title') || '') + ' ' + (x.getAttribute('data-title') || '') + ' ' + (x.getAttribute('alt') || '')).join(' ')) || [...e.querySelectorAll('img')].some(i => /flag/i.test(i.getAttribute('src') || ''));
        const hit = items.find(isFlag) || (isFlag(box) && !items.length ? box : null);
        if (hit) {
            const text = (hit.textContent + ' ' + [...hit.querySelectorAll('*')].map(x => ['title', 'data-title', 'alt'].map(a => x.getAttribute(a) || '').join(' ')).join(' ')).replace(/\s+/g, ' ').trim();
            const pm = /(\+?\s*\d+(?:[.,]\d+)?\s*%)\s*([A-Za-zÀ-ž ]{0,28})/.exec(text);
            return { def: /obrann/i.test(text), text: pm ? (pm[1].replace(/\s+/g, '') + ' ' + pm[2].trim()).trim() : '' };
        }
        return doc.querySelector('a[href*="screen=flags"]') ? { none: 1 } : null;
    }
    function parseFlag(doc) {
        const box = doc.querySelector('#show_flags') || [...doc.querySelectorAll('[id]')].find(e => /flag/i.test(e.id));
        if (!box) return parseFlagFromEffects(doc);
        const vis = box.cloneNode(true);
        // schované části (výběr vlajek apod.) nepočítat
        [...vis.querySelectorAll('[style]')].filter(e => /display\s*:\s*none/i.test(e.getAttribute('style') || '')).forEach(e => e.remove());
        vis.querySelectorAll('h4, script, style').forEach(e => e.remove());
        const imgs = [...vis.querySelectorAll('img')].filter(i => /\/flags?\//i.test(i.getAttribute('src') || ''));
        const text = (vis.textContent + ' ' + [...vis.querySelectorAll('*')].map(e => ['title', 'alt', 'data-title'].map(a => e.getAttribute(a) || '').join(' ')).join(' ')).replace(/\s+/g, ' ').trim();
        if (imgs.length > 1) return null;   // je vidět víc vlajek najednou (výběr) – nejde poznat, která je přiřazená
        const pm = /(\+?\s*\d+(?:[.,]\d+)?\s*%)\s*([A-Za-zÀ-ž ]{0,28})/.exec(text);
        const label = pm ? (pm[1].replace(/\s+/g, '') + ' ' + pm[2].trim()).trim() : '';
        const tm = imgs.length ? /\/flags?\/(?:[a-z]+\/)?(\d+)_(\d+)/i.exec(imgs[0].getAttribute('src')) : null;
        if (!imgs.length && !pm) return { none: 1 };
        // obranná vlajka: podle popisu („obranná síla“), jinak podle čísla obrázku (4 = obranná síla)
        const def = /obrann/i.test(text) || (!!tm && tm[1] === '4' && !/útočn|produkc|surovin|rekrut|štěst|obyvatel|minc|kořist/i.test(text));
        return { def, text: label };
    }
    // Podpory na cestě, které dopadnou před 1. útokem: kolik v nich jde jednotek.
    // { n, known, pending, hidden, total: {jednotka: počet}, pop } – jednotky podpory hra ukazuje v detailu příkazu
    function incomingSupport(a, load) {
        const out = { n: (a.supIds || []).length, known: 0, pending: 0, hidden: 0, skipped: 0, total: {}, pop: 0 };
        const cache = loadUnitCache();
        (a.supIds || []).forEach((id, i) => {
            if (!id) { out.hidden++; return; }
            const c = cache[id];
            if (c && c.u) { out.known++; for (const [u, n] of Object.entries(c.u)) out.total[u] = (out.total[u] || 0) + n; return; }
            if (c && (c.na || c.err)) { out.hidden++; return; }
            if (load && i < SUP_AUTO_MAX) { requestUnits(id); out.pending++; } else out.skipped++;
        });
        out.pop = DEF_UNITS.reduce((s, u) => s + (out.total[u] || 0) * DEF_POP[u], 0);
        return out;
    }
    function requestDefense(vid, force) {
        const c = defCache.get(vid);
        if (!vid || defPending.has(vid) || (c && !force && Date.now() - c.at < DEF_TTL_MS)) return;
        defPending.add(vid);
        defChain = defChain.then(() => wait(300)).then(async () => {
            const t = new URLSearchParams(location.search).get('t');   // zastoupení
            const base = `/game.php?${t ? 't=' + encodeURIComponent(t) + '&' : ''}village=${vid}&screen=`;
            const r = await fetch(base + 'place&mode=units', { credentials: 'include' });
            const html = await r.text();
            // hra u cizí vesnice vrátí nádvoří jiné (aktuální) vesnice – to by ukázalo cizí čísla
            const m = /"village":\{"id":(\d+)/.exec(html);
            if (m && m[1] !== String(vid)) return { na: 1 };
            let res = parsePlaceDefense(new DOMParser().parseFromString(html, 'text/html'));
            const wall1 = parseWall(html);
            let flag = null, wall2 = null, ovUnits = null;
            try {   // vlajka (a hradby / jednotky, kdyby chyběly) z náhledu vesnice
                await wait(300);
                const r2 = await fetch(base + 'overview', { credentials: 'include' });
                const html2 = await r2.text();
                const m2 = /"village":\{"id":(\d+)/.exec(html2);
                if (!m2 || m2[1] === String(vid)) {
                    const doc2 = new DOMParser().parseFromString(html2, 'text/html');
                    flag = parseFlag(doc2);
                    wall2 = parseWall(html2);
                    ovUnits = parseOverviewUnits(doc2);
                }
            } catch (e) { /* vlajka zůstane neznámá */ }
            // nádvoří nic neukázalo (nebo se nedalo přečíst) → jednotky z náhledu vesnice
            if ((!res || res.empty) && ovUnits && Object.keys(ovUnits).length) res = { total: ovUnits, rows: 1, from: 'náhled vesnice' };
            if (!res) return { na: 1 };
            if (res.empty && !ovUnits) res.unsure = true;   // nádvoří nic neukázalo a náhled vesnice jednotky neuvádí – nula není jistá
            res.wall = wall1 != null ? wall1 : wall2;
            res.flag = flag;
            return res;
        }).then(res => { defCache.set(vid, { ...res, at: Date.now() }); }, () => { defCache.set(vid, { err: 1, at: Date.now() }); })
            .then(() => { defPending.delete(vid); rerunAll(); });
    }
    // attacked = [{ target, tname, vid, n, offs, supBefore }] seřazené podle prvního útoku
    function defenseHtml(attacked) {
        if (!attacked.length) return '';
        const autoOn = defAutoOn();
        const auto = autoOn ? (defManual || attacked.length <= DEF_AUTO_MAX) : Date.now() < defOnceUntil;
        const shown = attacked.slice(0, DEF_SHOW_MAX);
        const autoLink = ` · <a href="#" data-dkdefauto title="${autoOn ? 'Teď se obrana napadených vesnic načítá sama. Klikni a bude se načítat jen na tvoje kliknutí.' : 'Teď se obrana načítá jen na tvoje kliknutí. Klikni a bude se načítat sama (do ' + DEF_AUTO_MAX + ' napadených vesnic).'}">načítat samo: <b>${autoOn ? 'ANO' : 'NE'}</b></a>`;
        // vypnuté samo-načítání a nic načteného → jen krátký řádek s odkazem
        if (!autoOn && !auto && !shown.some(a => a.vid && (defCache.has(a.vid) || defPending.has(a.vid))))
            return `🧱 <b>Obrana ve vesnicích:</b> <a href="#" data-dkdef title="Načte, co teď stojí v napadených vesnicích (obrana, hradby, vlajka, paladin) a co dopadne v podporách před 1. útokem.">načíst (${shown.length} ${shown.length === 1 ? 'vesnice' : 'vesnic'})</a>` + autoLink;
        const per = defPerOff();
        const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
        let oldest = 0;
        const parts = shown.map(a => {
            if (auto && a.vid) requestDefense(a.vid);
            const c = a.vid ? defCache.get(a.vid) : null;
            let txt;
            if (c && c.total) {
                oldest = Math.max(oldest, Date.now() - c.at);
                const pop = DEF_UNITS.reduce((s, u) => s + (c.total[u] || 0) * DEF_POP[u], 0);
                const other = Object.entries(c.total).filter(([u]) => !DEF_UNITS.includes(u) && u !== 'knight').map(([u, n]) => `${(UNIT_NAMES[u] || u).replace(/^\S+\s/, '')} ${fmtN(n)}`).join(', ');
                const need = a.offs * per;
                // co ještě dopadne před 1. útokem
                const inc = incomingSupport(a, auto);
                const atHit = pop + inc.pop;   // obrana ve chvíli 1. útoku (to, co stojí teď + podpory na cestě)
                const incTxt = !inc.n ? '' :
                    ` · <span title="${esc('Podpory na cestě, které dopadnou před 1. útokem: ' + (inc.known ? DEF_UNITS.map(u => DEF_SHORT[u] + ' ' + fmtN(inc.total[u] || 0)).join(', ') + (inc.total.knight ? ', paladin ' + inc.total.knight : '') : 'jednotky zatím neznám') + '. Počet jednotek hra ukazuje v detailu příkazu podpory.')}">před 1. útokem dopadne ještě <b>${inc.n}×</b> podpora` +
                    (inc.known ? `: <b>+${fmtN(inc.pop)}</b> obyv. (${DEF_UNITS.filter(u => inc.total[u]).map(u => DEF_SHORT[u] + ' ' + fmtN(inc.total[u])).join(' · ') || 'žádný def'})` : '') +
                    (inc.pending ? ` <span style="color:#6b5a3a">(načítám ${inc.pending}…)</span>` : '') +
                    (inc.hidden ? ` <span style="color:#8b0000">(u ${inc.hidden} nevidím jednotky)</span>` : '') +
                    (inc.skipped ? ` <span style="color:#8b0000">(${inc.skipped} nenačteno)</span>` : '') +
                    (inc.known ? ` → při útoku <b>${fmtN(atHit)}</b>` : '') + '</span>';
                txt = `<span title="${esc('Ve vesnici stojí (vlastní + podpory, ' + c.rows + ' řádků, zdroj: ' + (c.from || 'nádvoří') + (c.check ? ', ' + c.check : '') + '): ' + DEF_UNITS.map(u => DEF_SHORT[u] + ' ' + fmtN(c.total[u] || 0)).join(', ') + (other ? ' · ostatní: ' + other : '') + '. Obyvatelé: kopí, meč a luk 1, těžká kavalerie 6.')}">` +
                    `obrana <b>${fmtN(pop)}</b> obyv. (${DEF_UNITS.filter(u => c.total[u]).map(u => DEF_SHORT[u] + ' ' + fmtN(c.total[u])).join(' · ') || 'nic'})</span>` +
                    (c.unsure ? ' <b style="color:#8b0000" title="Na nádvoří jsem nenašel žádné jednotky a náhled vesnice je neuvádí – nula nemusí být pravda. Klikni na 🛠 nesedí to? a pošli mi údaje.">(nejisté!)</b>' : '') +
                    (a.offs
                        ? ` · <span title="Za offku se počítá každý útok kromě špehů a šlechticů; vlak bez čističe = 1 offka (jde s 1. šlechticem). Fejk od offky rozeznat nejde.">${a.offs === 1 ? 'jde' : a.offs <= 4 ? 'jdou' : 'jde'} <b>${a.offs}</b> ${defOffWord(a.offs)} × ${defK(per)} = potřeba ${fmtN(need)}</span> → ` +
                          (atHit >= need ? `<b style="${DEF_CHIP_OK}">DOST DEFU</b>` + (pop < need ? ' <span style="color:#6b5a3a">(až s podporami na cestě)</span>' : '')
                              : `<b style="${DEF_CHIP_BAD}">MÁLO DEFU</b> chybí <b>${fmtN(need - atHit)}</b>` + (inc.pending || inc.hidden || inc.skipped ? ' <span style="color:#6b5a3a">(bez podpor, u kterých neznám jednotky)</span>' : ''))
                        : ' · <span style="color:#6b5a3a">jdou jen špehové</span>') +
                    incTxt +
                    ' · paladin ' + (c.total.knight ? '<b style="color:#1d6b1d">ANO</b>' : inc.total.knight ? '<b style="color:#1d6b1d">dorazí před útokem</b>' : `<b style="${DEF_CHIP_BAD}">NE</b>`) +
                    ' · ' + (c.wall == null ? '<span style="color:#6b5a3a">hradby nevidím</span>'
                        : c.wall >= WALL_TARGET ? `hradby <b style="color:#1d6b1d">${c.wall} ✓</b>`
                            : `<b style="${DEF_CHIP_BAD}">⚠️ HRADBY ${c.wall}</b> (má být ${WALL_TARGET})`) +
                    ' · ' + (!c.flag ? '<span style="color:#6b5a3a">vlajku nevidím</span>'
                        : c.flag.none ? `<b style="${DEF_CHIP_BAD}">⚠️ BEZ VLAJKY</b> (dej obrannou)`
                            : c.flag.def ? `vlajka <b style="color:#1d6b1d">obranná${c.flag.text && /\d/.test(c.flag.text) ? ' ' + esc(c.flag.text.split(' ')[0]) : ''} ✓</b>`
                                : `<b style="${DEF_CHIP_BAD}">⚠️ VLAJKA NENÍ OBRANNÁ</b>${c.flag.text ? ' (' + esc(c.flag.text) + ')' : ''}`);
            } else if (c && c.na) txt = '<span style="color:#6b5a3a">jednotky ve vesnici nevidím</span>';
            else if (c && c.err) txt = '<span style="color:#8b0000">nepodařilo se načíst</span>';
            else if (!a.vid) txt = '<span style="color:#6b5a3a">neznám číslo vesnice</span>';
            else txt = auto || defPending.has(a.vid) ? '<span style="color:#6b5a3a">načítám…</span>' : '<span style="color:#6b5a3a">nenačteno</span>';
            return `<b>${a.tname.replace(/</g, '&lt;')} (${a.target})</b>: ${txt}` + (a.supBefore && !(c && c.total) ? ` · před 1. útokem dopadne ještě <b>${a.supBefore}×</b> podpora` : '');
        });
        // víc vesnic = každá na vlastním řádku (ať se to dá rychle přečíst)
        return '🧱 <b>Ve vesnici teď:</b> ' + (parts.length > 1 ? '<br>&nbsp;• ' + parts.join('<br>&nbsp;• ') + '<br>&nbsp;' : parts.join('')) +
            (attacked.length > shown.length ? ` · a dalších ${attacked.length - shown.length} vesnic` : '') +
            (!auto ? ` · <a href="#" data-dkdef>načíst obranu (${Math.min(attacked.length, DEF_SHOW_MAX)} vesnic)</a>` : '') +
            (oldest ? ` · <span style="color:#6b5a3a">stav před ${Math.floor(oldest / 60000)} min</span> <a href="#" data-dkdefre title="Načíst znovu">↻</a>` : '') +
            ` · <a href="#" data-dkdefset title="Kolik obyvatel obrany počítat na jednu offku – klikni a změň">${defK(per)} obyv. na offku ✎</a>` + autoLink +
            (attacked.some(a => a.vid) ? ` · <a href="#" data-dkdefdiag="${attacked.find(a => a.vid).vid}" title="Když obrana, hradby nebo vlajka nesedí: vypíše údaje o stránkách hry, které mi pošli">🛠 nesedí to?</a>` : '');
    }
    // Údaje pro opravu: co hra vrací na Nádvoří → Jednotky a v náhledu vesnice (bez jmen a souřadnic cizích hráčů)
    async function defDiag(vid) {
        const gd = window.game_data || {};
        const t = new URLSearchParams(location.search).get('t');
        const base = `/game.php?${t ? 't=' + encodeURIComponent(t) + '&' : ''}village=${vid}&screen=`;
        const cut = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
        const out = ['DK-Označení ' + VERSION + ' · zařízení: ' + (gd.device || '?') + ' · mobilní: ' + (window.mobile ? 'ano' : 'ne') + ' · rychlá volba: ' + (FROM_TM ? 'ne' : 'ano') + ' · vesnice ' + vid];
        try {
            const html = await (await fetch(base + 'place&mode=units', { credentials: 'include' })).text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const m = /"village":\{"id":(\d+)/.exec(html);
            out.push('NÁDVOŘÍ: délka ' + html.length + ' · vesnice na stránce ' + (m ? m[1] : '?') + ' · #units_home ' + (doc.querySelector('#units_home') ? 'ano' : 'ne') + ' · hradby ' + parseWall(html));
            out.push(' nadpisy: ' + [...doc.querySelectorAll('h2, h3, h4')].slice(0, 12).map(h => cut(h.textContent, 25)).join(' | '));
            const res = parsePlaceDefense(doc);
            out.push(' přečteno: ' + (res ? JSON.stringify(res) : 'nic'));
            let k = 0;
            for (const tb of doc.querySelectorAll('table')) {
                const hd = defFindUnitHeader(tb);
                if (!hd || tb.querySelector('table')) continue;
                if (++k > 3) break;
                out.push(' tabulka ' + k + ': id=' + (tb.id || '-') + ' třída=' + (tb.className || '-') + ' řádků=' + tb.rows.length + ' sloupce=' + hd.cols.map(c => c.idx + ':' + c.unit).join(','));
                [...tb.rows].slice(0, 7).forEach((tr, i) => out.push('  ř' + i + ': ' + [...tr.cells].slice(0, 16).map((c, j) => c.tagName[1] + (j === 0 ? '[' + (c.textContent.trim() ? 'text' : (c.querySelector('img') ? 'obr' : 'prázdné')) + ']' : '=' + cut(c.textContent, 7))).join(' ')));
            }
            if (!k) out.push(' žádná tabulka s obrázky jednotek · id na stránce: ' + [...doc.querySelectorAll('#content_value [id]')].slice(0, 25).map(e => e.id).join(', '));
        } catch (e) { out.push('NÁDVOŘÍ: chyba ' + e.message); }
        try {
            const html = await (await fetch(base + 'overview', { credentials: 'include' })).text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const m = /"village":\{"id":(\d+)/.exec(html);
            out.push('NÁHLED: délka ' + html.length + ' · vesnice na stránce ' + (m ? m[1] : '?') + ' · hradby ' + parseWall(html));
            out.push(' jednotky: ' + JSON.stringify(parseOverviewUnits(doc)) + ' · [data-count] ' + doc.querySelectorAll('[data-count]').length + ' · #show_units ' + (doc.querySelector('#show_units') ? 'ano' : 'ne'));
            const fl = [...doc.querySelectorAll('[id]')].filter(e => /flag/i.test(e.id));
            out.push(' vlajka: přečteno ' + JSON.stringify(parseFlag(doc)) + ' · prvky: ' + (fl.length ? fl.slice(0, 4).map(e => '#' + e.id + ' „' + cut(e.textContent, 90) + '“ obr: ' + [...e.querySelectorAll('img')].slice(0, 3).map(i => (i.getAttribute('src') || '').split('/').slice(-2).join('/')).join(',')).join(' || ') : 'žádný prvek s „flag“ v id'));
            const ef = doc.querySelector('#show_effects');
            out.push(' efekty: ' + (ef ? '„' + cut(ef.textContent, 260) + '“ obr: ' + [...ef.querySelectorAll('img')].slice(0, 6).map(i => (i.getAttribute('src') || '').split('/').slice(-2).join('/')).join(',') + ' · popisky: ' + cut([...ef.querySelectorAll('[title], [data-title]')].map(x => x.getAttribute('title') || x.getAttribute('data-title')).join(' | '), 200) : 'okénko není') + ' · odkaz na vlajky: ' + (doc.querySelector('a[href*="screen=flags"]') ? 'ano' : 'ne'));
            out.push(' okénka: ' + [...doc.querySelectorAll('[id^="show_"], .widget[id], .vis.widget')].slice(0, 30).map(e => e.id || e.className).join(', '));
        } catch (e) { out.push('NÁHLED: chyba ' + e.message); }
        return out.join('\n');
    }
    function showDiag(text) {
        let box = document.getElementById('dk-diag');
        if (box) box.remove();
        box = document.createElement('div');
        box.id = 'dk-diag';
        box.style.cssText = 'position:fixed;left:8px;right:8px;top:60px;z-index:100000;background:#f4e4bc;border:2px solid #7d510f;border-radius:6px;padding:8px;font:12px Verdana,Arial,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.5)';
        box.innerHTML = '<b>Údaje pro opravu</b> – celé to zkopíruj a pošli mi: <button type="button" style="float:right">✖ zavřít</button><textarea readonly style="width:100%;height:220px;margin-top:6px;font:11px monospace;box-sizing:border-box"></textarea>';
        box.querySelector('textarea').value = text;
        box.querySelector('button').onclick = () => box.remove();
        document.body.appendChild(box);
        try { const ta = box.querySelector('textarea'); ta.focus(); ta.select(); } catch (e) { /* nic */ }
    }

    function markSnipes(table, cols, fixed) {
        const rows = [...table.querySelectorAll('tr')].filter(r => !r.querySelector('th') && r.cells && r.cells.length > 2);
        const ai = arrivalCol(rows, cols);
        const now = Date.now();
        const list = [];
        for (const row of rows) {
            const ti = fixed ? -1 : cols.target >= 0 ? cols.target : [...row.cells].findIndex(c => coordRe.test(c.textContent));
            const tc = ti >= 0 ? row.cells[ti] : null;
            const target = fixed ? fixed.target : rowCoords(tc);
            const rem = row.cells[cols.remaining] ? parseDurationMs(row.cells[cols.remaining].textContent) : null;
            const t = ai >= 0 && row.cells[ai] ? parseArrival(row.cells[ai].textContent, rem, now) : null;
            if (!target || t == null) { setSnipe(row, null); continue; }
            const sup = isSupport(row);
            const badge = row.cells[0].querySelector('.dk-badge');
            const label = row.cells[0].querySelector('.quickedit-label');
            const noble = !sup && (/šlechtic/i.test(badge ? badge.textContent : '') || detectFromGame(row.cells[0]) === 'snob' || /šlecht|dědek/i.test(label ? label.textContent : ''));
            const cid = getCommandId(row);
            let vid = fixed ? fixed.vid : null;
            if (!fixed && tc) {
                const a = tc.querySelector('a[href*="info_village"], a[href*="screen=overview"]');
                const href = a ? a.getAttribute('href') : '';
                const m = /screen=info_village/.test(href) ? /[?&]id=(\d+)/.exec(href) : /[?&]village=(\d+)/.exec(href);
                if (m) vid = m[1];
            }
            // špeh jen když je to jisté – „≥ Špeh“ znamená „špeh nebo cokoli pomalejšího“, tedy klidně offka
            const spy = !sup && !noble && !/≥/.test(row.cells[0].textContent) && (/špeh/i.test(badge ? badge.textContent : '') || detectFromGame(row.cells[0]) === 'spy');
            list.push({ row, target, vid, tname: fixed ? fixed.tname : tc.textContent.split('(')[0].trim(), t, sup, noble, spy, id: cid ? cid.slice(1) : null, spec: null,
                rem, arrTxt: ai >= 0 && row.cells[ai] ? row.cells[ai].textContent.replace(/\s+/g, ' ').trim().replace(/:(\d{3})$/, '') : '',
                from: cols && cols.origin >= 0 && row.cells[cols.origin] ? rowCoords(row.cells[cols.origin]) : null,
                player: cols && cols.player >= 0 && row.cells[cols.player] ? row.cells[cols.player].textContent.replace(/\s+/g, ' ').trim() : '' });
        }

        if (!fixed) tgNobles(list.filter(x => x.noble && (x.rem == null || x.rem > 0)));   // nový útok se šlechtou → zpráva na Telegram (každý příkaz jednou)

        // vlny se šlechtou podle cíle
        const byT = new Map();
        for (const it of list) { if (!byT.has(it.target)) byT.set(it.target, []); byT.get(it.target).push(it); }
        const lines = [];
        for (const all of byT.values()) {
            const att = all.filter(x => !x.sup).sort((a, b) => a.t - b.t);
            const sups = all.filter(x => x.sup).sort((a, b) => a.t - b.t);
            const waves = [];
            for (const a of att) {
                const w = waves[waves.length - 1];
                if (w && a.t - w[w.length - 1].t <= SNIPE_WAVE_GAP_MS) w.push(a); else waves.push([a]);
            }
            for (const w of waves) {
                const nobles = w.filter(x => x.noble);
                if (!nobles.length) continue;
                const start = w[0].t, lastNoble = nobles[nobles.length - 1].t;
                // podpory po prvním útoku vlny a před posledním šlechticem
                const catching = sups.filter(s => s.t > start && s.t < lastNoble);
                for (const s of catching) {
                    const k = nobles.findIndex(nb => nb.t > s.t) + 1;
                    requestUnits(s.id);
                    const info = unitInfo(s.id), c = s.id ? loadUnitCache()[s.id] : null;
                    s.info = info;
                    s.spec = {
                        text: `🛡️ před ${k}. šlechticem` + (info ? ` · ${fmtN(info.total)} j.` : c && c.na ? ' · jednotky nevidím' : c && c.err ? ' · jednotky se nenačetly' : ' · …'),
                        bg: '#1d5e8b',
                        warn: info && info.weight <= SMALL_LIMIT ? 'MÁLO JEDNOTEK' : '',
                        title: `Podpora dopadne mezi útoky vlny – před ${k}. šlechticem.` + (info ? ` Jednotek ${fmtN(info.total)}` + (info.heavy ? ` (z toho těžká kavalerie ${fmtN(info.heavy)}, počítá se ${String(HEAVY_WEIGHT).replace('.', ',')}×)` : '') + `. Málo = do ${SMALL_LIMIT}.` : ''),
                    };
                }
                let firstCaught = 0, weak = false, unknown = false;
                nobles.forEach((nb, i) => {
                    const before = catching.filter(s => s.t < nb.t);
                    if (!before.length) {
                        nb.spec = { text: '❌ nechyceno', bg: '#8b0000', warn: '', title: 'Před tímhle šlechticem nedopadne po začátku vlny žádná podpora.' };
                        return;
                    }
                    const known = before.filter(s => s.info);
                    const weight = known.reduce((a, s) => a + s.info.weight, 0), total = known.reduce((a, s) => a + s.info.total, 0);
                    const strong = weight > SMALL_LIMIT, unk = !strong && known.length < before.length;
                    if (!firstCaught) { firstCaught = i + 1; weak = !strong && !unk; unknown = unk; }
                    nb.spec = {
                        text: (strong ? '✅ chyceno' : unk ? '✅ chyceno?' : '⚠️ chyceno') + ` · ${before.length}× podpora` + (known.length ? ` ${fmtN(total)} j.` : ''),
                        bg: strong ? '#1d6b1d' : unk ? '#5a6b1d' : '#a05a00',
                        warn: !strong && !unk ? 'MÁLO JEDNOTEK' : '',
                        title: `Před tímhle šlechticem dopadne do vesnice ${before.length} podpor (po začátku vlny).` + (unk ? ' U některých nejsou vidět jednotky.' : ''),
                    };
                });
                lines.push(`<b>${w[0].tname.replace(/</g, '&lt;')} (${w[0].target})</b> – vlak ${nobles.length}× šlechtic: ` +
                    (!firstCaught ? '<span style="color:#8b0000"><b>nechycený</b> (žádná podpora mezi útoky)</span>'
                        : (firstCaught === 1 ? '<span style="color:#1d6b1d"><b>chycený celý</b> (podpora před 1. šlechticem)</span>' : `<span style="color:#1d6b1d"><b>chycený od ${firstCaught}. šlechtice</b></span>`) +
                          (weak ? ' <b style="color:#fff;background:#c00000;padding:0 4px;border-radius:3px">MÁLO JEDNOTEK</b>' : unknown ? ' <span style="color:#6b5a3a">(jednotky nevidím)</span>' : '')));
            }
        }
        for (const it of list) setSnipe(it.row, it.spec);

        // BETON: napadené vesnice – co v nich teď stojí a kolik podpor ještě dopadne před prvním útokem
        const attacked = [];
        for (const all of byT.values()) {
            const att = all.filter(x => !x.sup).sort((a, b) => a.t - b.t);
            if (!att.length) continue;
            const withId = all.find(x => x.vid);
            // offky: každý útok kromě špehů a šlechticů; vlak, se kterým nejde žádný jiný útok, = 1 offka (jde s 1. šlechticem)
            let offs = 0, wave = [];
            const closeWave = () => { const o = wave.filter(x => !x.noble && !x.spy).length; offs += o || (wave.some(x => x.noble) ? 1 : 0); wave = []; };
            for (const a of att) { if (wave.length && a.t - wave[wave.length - 1].t > SNIPE_WAVE_GAP_MS) closeWave(); wave.push(a); }
            closeWave();
            attacked.push({ target: att[0].target, tname: att[0].tname, vid: withId ? withId.vid : null, t: att[0].t, n: att.length, offs, supBefore: all.filter(x => x.sup && x.t < att[0].t).length,
                supIds: all.filter(x => x.sup && x.t < att[0].t).sort((x, y) => x.t - y.t).map(x => x.id) });
        }
        attacked.sort((a, b) => a.t - b.t);
        const defHtml = defenseHtml(attacked);

        // souhrn nad tabulkou
        let box = document.getElementById('dk-snipes');
        const html = [lines.length ? '🛡️ <b>Vlaky a podpory mezi nimi:</b> ' + lines.join(' · ') : '', defHtml].filter(Boolean).join('<div style="height:4px"></div>');
        if (!html) { if (box) box.remove(); return; }
        if (!box) {
            box = document.createElement('div');
            box.id = 'dk-snipes';
            box.style.cssText = 'margin:6px 0;padding:6px 8px;background:#f4e4bc;border:1px solid #7d510f;border-radius:4px;font:12px Verdana,Arial,sans-serif;';
            table.parentNode.insertBefore(box, table);
        }
        if (box.dataset.sig !== html) {
            box.dataset.sig = html; box.innerHTML = html;
            const ld = box.querySelector('[data-dkdef]');
            if (ld) ld.onclick = (e) => { e.preventDefault(); defManual = true; defOnceUntil = Date.now() + DEF_ONCE_MS; rerunAll(); };
            const re = box.querySelector('[data-dkdefre]');
            if (re) re.onclick = (e) => { e.preventDefault(); defCache.clear(); defManual = true; defOnceUntil = Date.now() + DEF_ONCE_MS; rerunAll(); };
            const au = box.querySelector('[data-dkdefauto]');
            if (au) au.onclick = (e) => { e.preventDefault(); const on = !defAutoOn(); defAutoSet(on); defManual = false; defOnceUntil = 0; rerunAll(); };
            const dg = box.querySelector('[data-dkdefdiag]');
            if (dg) dg.onclick = async (e) => { e.preventDefault(); dg.textContent = '🛠 načítám…'; let txt; try { txt = await defDiag(dg.dataset.dkdefdiag); } catch (err) { txt = 'chyba: ' + err.message; } dg.textContent = '🛠 nesedí to?'; showDiag(txt); };
            const st = box.querySelector('[data-dkdefset]');
            if (st) st.onclick = (e) => {
                e.preventDefault();
                const v = window.prompt('Kolik obyvatel obrany počítat na jednu offku? (např. 25k nebo 25000)', String(defPerOff()));
                if (v == null) return;
                const num = defParseAmount(v);
                if (!(num > 0)) return;
                try { localStorage.setItem(DEF_PER_OFF_KEY, String(num)); } catch (err) { /* nic */ }
                rerunAll();
            };
        }
    }

    function processAttacks() {
        const table = document.getElementById('incomings_table');
        if (!table) return;

        const cols = findColumns(table);
        colorOrigins(table, cols);
        const store = loadStore();
        let changed = false;
        let fresh = 0;

        table.querySelectorAll('tr').forEach(row => {
            if (row.querySelector('th')) return;
            if (!row.cells || row.cells.length <= Math.max(cols.dist, cols.remaining)) return;

            const cell = row.cells[0];
            if (!cell) return;
            // podpora: žádný odznak; odznak z dřívější verze smazat i z úložiště
            if (isSupport(row)) {
                cell.querySelectorAll('.dk-badge').forEach(b => b.remove());
                const sid = getCommandId(row);
                if (sid && store[sid]) { delete store[sid]; changed = true; }
                return;
            }
            if (cell.querySelector('.dk-badge')) return;

            const id = getCommandId(row);

            // 1) už známe z dřívějška
            if (id && store[id]) {
                addBadge(cell, store[id]);
                return;
            }

            // 2) hra sama ukazuje jednotku (ikonka / přejmenovaný příkaz)
            const gameUnit = detectFromGame(cell);
            if (gameUnit) {
                const info = { text: UNIT_NAMES[gameUnit], est: false, src: 'game', at: Date.now() };
                addBadge(cell, info);
                if (id) { store[id] = info; changed = true; }
                fresh++;
                return;
            }

            // 3) odhad z doby letu – jen se skutečnými rychlostmi světa (jinak by vyšel špatně a neuložil se)
            if (!speedsLoaded && !speedsFailed) return;
            // vzdálenost PŘESNĚ ze souřadnic – v tabulce je zaokrouhlená na 0,1 pole,
            // a to u pomalých jednotek dělá i minuty (beranidlo pak vyšlo jako šlechtic)
            const shown = parseFloat((row.cells[cols.dist].textContent || '').replace(',', '.'));
            const remaining = parseDurationMs(row.cells[cols.remaining].textContent);
            const xy = exactDistance(row, cols);
            const dist = xy || shown;
            if (!(dist > 0) || remaining === null) return;

            const e = estimate(dist, remaining, xy ? 0 : 0.05);
            const info = { text: e.text, est: e.est, src: 'calc', at: Date.now(), rem: remaining, dist: Math.round(dist * 1000) / 1000 };
            addBadge(cell, info);
            // první odhad se uloží – po návratu na stránku se ukáže stejný (pozdější odhad by byl horší)
            if (id && speedsLoaded) { store[id] = info; changed = true; }
            fresh++;
        });

        if (changed) { pruneStore(store); saveStore(store); }
        markSnipes(table, cols);   // až po odznacích – šlechtice pozná podle nich
        if (fresh > 0) console.log('DK-Označení v5: nově označeno ' + fresh + ' útoků');
    }

    // ============================================================
    //  OBNOVOVÁNÍ – jen stránka příchozích a jen když nepracuješ
    // ============================================================
    let lastActivity = Date.now();
    ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'].forEach(ev =>
        window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true }));

    let nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
    let statusEl = null, statusText = null, armBtn = null, muteBtn = null, tgBtn = null;
    let refreshing = false;
    let failCount = 0;

    function userIsBusy() {
        const a = document.activeElement;
        const typing = a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
        return typing || Date.now() - lastActivity < IDLE_BEFORE_REFRESH_MS;
    }

    // ============================================================
    //  TELEGRAM – zpráva na telefon (ochrana proti botům / odhlášení, nový útok se šlechtou)
    // ============================================================
    // Skript jen POSÍLÁ ZPRÁVU tvému vlastnímu botovi; ve hře nic nedělá. Funguje, dokud je stránka Příchozí otevřená.
    // Nastavení (token bota a chat ID) je uložené jen v tomhle prohlížeči.
    const TG_KEY = 'dk_telegram', TG_SEEN_KEY = 'dk_telegram_seen_' + ((window.game_data && window.game_data.world) || location.host);
    const TG_SEEN_TTL = 4 * 24 * 3600 * 1000;
    const TG_ALARM_GAP = 10 * 60 * 1000;      // stejné varování nejdřív za 10 minut znovu
    const tgCfg = () => { let c = {}; try { c = JSON.parse(localStorage.getItem(TG_KEY)) || {}; } catch (e) { /* nic */ } return { token: String(c.token || '').trim(), chat: String(c.chat || '').trim(), bot: c.bot !== false, noble: c.noble !== false }; };
    const tgSave = (c) => { try { localStorage.setItem(TG_KEY, JSON.stringify(c)); } catch (e) { /* nic */ } };
    const tgReady = () => { const c = tgCfg(); return !!(c.token && c.chat); };
    const tgWho = () => { const gd = window.game_data || {}; return (gd.world || location.host.split('.')[0]) + (gd.player && gd.player.name ? ' · ' + gd.player.name : ''); };
    // pošle zprávu; vrací { ok, error } (error = text chyby od Telegramu nebo z prohlížeče)
    async function tgSend(text, cfg) {
        const c = cfg || tgCfg();
        if (!c.token || !c.chat) return { ok: false, error: 'chybí token nebo chat ID' };
        const url = 'https://api.telegram.org/bot' + encodeURIComponent(c.token).replace(/%3A/gi, ':') + '/sendMessage';
        const body = new URLSearchParams({ chat_id: c.chat, text: String(text).slice(0, 3900), disable_web_page_preview: 'true' });
        try {
            const r = await fetch(url, { method: 'POST', body });
            const j = await r.json();
            return j && j.ok ? { ok: true } : { ok: false, error: (j && j.description) || ('HTTP ' + r.status) };
        } catch (e) {
            // prohlížeč odpověď nepustil → náhradní cesta bez čtení odpovědi (zpráva většinou dojde i tak)
            try { new Image().src = url + '?' + body.toString(); } catch (e2) { /* nic */ }
            return { ok: false, maybe: true, error: 'prohlížeč nepustil odpověď (' + e.message + ') – zkusil jsem to náhradní cestou, podívej se do Telegramu' };
        }
    }
    // chat ID z poslední zprávy, kterou jsi botovi napsal
    async function tgFindChat(token) {
        const r = await fetch('https://api.telegram.org/bot' + encodeURIComponent(token).replace(/%3A/gi, ':') + '/getUpdates');
        const j = await r.json();
        if (!j.ok) throw new Error(j.description || 'Telegram vrátil chybu');
        const m = (j.result || []).map(u => u.message || u.edited_message || u.channel_post || (u.my_chat_member && { chat: u.my_chat_member.chat })).filter(x => x && x.chat);
        if (!m.length) throw new Error('bot zatím nedostal žádnou zprávu – napiš mu v Telegramu cokoli (třeba /start) a zkus to znovu');
        return String(m[m.length - 1].chat.id);
    }
    // varování (ochrana proti botům / odhlášení) – jednou za čas, ne při každém obnovení
    let tgLastAlarm = { text: '', at: 0 };
    function tgAlarm(reason) {
        const c = tgCfg();
        if (!c.bot || !c.token || !c.chat) return;
        const now = Date.now();
        if (tgLastAlarm.text === reason && now - tgLastAlarm.at < TG_ALARM_GAP) return;
        tgLastAlarm = { text: reason, at: now };
        tgSend('⚠️ DK ' + tgWho() + '\n' + reason + '\nDokud to nevyřešíš, příchozí útoky se neobnovují.');
    }
    // nové útoky se šlechtou – každý příkaz se hlásí jen jednou
    const tgDate = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return d.getDate() + '.' + (d.getMonth() + 1) + '. ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); };
    const tgIn = (ms) => { const sx = Math.max(0, Math.round(ms / 1000)); return Math.floor(sx / 3600) + ':' + String(Math.floor(sx / 60) % 60).padStart(2, '0') + ':' + String(sx % 60).padStart(2, '0'); };
    function tgNobles(nobles) {
        const c = tgCfg();
        if (!c.noble || !c.token || !c.chat || !nobles.length) return [];
        let seen = {};
        try { seen = JSON.parse(localStorage.getItem(TG_SEEN_KEY)) || {}; } catch (e) { /* nic */ }
        const now = Date.now();
        for (const k of Object.keys(seen)) if (now - seen[k] > TG_SEEN_TTL) delete seen[k];
        const fresh = nobles.filter(x => x.id && !seen[x.id]).sort((a, b) => a.t - b.t);
        if (!fresh.length) return [];
        for (const x of fresh) seen[x.id] = now;
        try { localStorage.setItem(TG_SEEN_KEY, JSON.stringify(seen)); } catch (e) { /* nic */ }
        // čas dopadu se bere tak, jak ho ukazuje hra (serverový čas), a „za jak dlouho“ ze sloupce Příchod za
        const line = (x) => '• ' + (x.tname || 'vesnice') + ' (' + x.target + ')' + (x.player || x.from ? ' ← ' + [x.player, x.from ? '(' + x.from + ')' : ''].filter(Boolean).join(' ') : '') +
            '\n   dopad ' + (x.arrTxt || tgDate(x.t)) + (x.rem != null ? ' (za ' + tgIn(x.rem) + ')' : '');
        const text = '👑 ŠLECHTA – DK ' + tgWho() + '\n' + (fresh.length > 1 ? 'Nových útoků se šlechtou: ' + fresh.length + '\n' : '') +
            fresh.slice(0, 12).map(line).join('\n') + (fresh.length > 12 ? '\n… a dalších ' + (fresh.length - 12) : '');
        tgSend(text);
        return fresh;
    }
    // okénko s nastavením
    function tgPanel() {
        let box = document.getElementById('dk-tg');
        if (box) { box.remove(); return; }
        const c = tgCfg(), escA = (x) => String(x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        box = document.createElement('div');
        box.id = 'dk-tg';
        box.style.cssText = 'position:fixed;right:10px;bottom:46px;z-index:100000;width:min(430px,calc(100vw - 20px));background:#f4e4bc;color:#000;border:2px solid #7d510f;border-radius:6px;padding:8px 10px;font:12px Verdana,Arial,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.5)';
        box.innerHTML = '<b>📨 Zprávy na Telegram</b> <button type="button" data-x style="float:right">✖</button>' +
            '<div style="margin:6px 0;font-size:11px;color:#5a4a2a">1) V Telegramu napiš <b>@BotFather</b> → <b>/newbot</b> → dostaneš token. 2) Svému novému botovi napiš cokoli (třeba /start). 3) Vlož token sem a klikni na „Zjistit chat ID“.</div>' +
            '<div style="display:grid;grid-template-columns:auto 1fr;gap:5px 8px;align-items:center">' +
            '<label>Token bota</label><input type="password" data-token autocomplete="off" value="' + escA(c.token) + '" placeholder="123456789:AA…">' +
            '<label>Chat ID</label><span style="display:flex;gap:6px"><input type="text" data-chat style="flex:1;min-width:0" value="' + escA(c.chat) + '"><button type="button" data-find>Zjistit chat ID</button></span></div>' +
            '<div style="margin:7px 0;display:flex;flex-direction:column;gap:3px">' +
            '<label><input type="checkbox" data-bot' + (c.bot ? ' checked' : '') + '> ochrana proti botům / odhlášení</label>' +
            '<label><input type="checkbox" data-noble' + (c.noble ? ' checked' : '') + '> nový útok se šlechtou</label></div>' +
            '<button type="button" data-save><b>Uložit</b></button> <button type="button" data-test>Uložit a poslat zkoušku</button>' +
            '<div data-msg style="margin-top:6px;min-height:14px"></div>' +
            '<div style="margin-top:4px;font-size:11px;color:#5a4a2a">Zprávy chodí, jen dokud je tahle stránka otevřená. Token je uložený jen v tomhle prohlížeči – použij bota, kterého máš jen na tohle.</div>';
        document.body.appendChild(box);
        const q = (sel) => box.querySelector(sel), msg = (t, bad) => { const m = q('[data-msg]'); m.textContent = t; m.style.color = bad ? '#8b0000' : '#1d6b1d'; };
        const read = () => ({ token: q('[data-token]').value.trim(), chat: q('[data-chat]').value.trim(), bot: q('[data-bot]').checked, noble: q('[data-noble]').checked });
        q('[data-x]').onclick = () => box.remove();
        q('[data-save]').onclick = () => { tgSave(read()); msg('Uloženo.' + (tgReady() ? '' : ' Zatím chybí token nebo chat ID – zprávy se neposílají.'), !tgReady()); updateStatusButtons(); };
        q('[data-find]').onclick = async () => {
            const token = q('[data-token]').value.trim();
            if (!token) { msg('Napřed vlož token bota.', true); return; }
            msg('Hledám…');
            try { q('[data-chat]').value = await tgFindChat(token); msg('Chat ID nalezeno – ulož to a pošli si zkoušku.'); } catch (e) { msg('Nepovedlo se: ' + e.message, true); }
        };
        q('[data-test]').onclick = async () => {
            const cur = read(); tgSave(cur); updateStatusButtons();
            msg('Posílám…');
            const r = await tgSend('✅ DK ' + tgWho() + '\nZkouška – zprávy z označování útoků chodí.', cur);
            msg(r.ok ? 'Odesláno – podívej se do Telegramu.' : 'Nepovedlo se: ' + r.error, !r.ok);
        };
    }

    // ============================================================
    //  ALARM – ochrana proti botům / odhlášení
    // ============================================================
    // Prohlížeč pustí zvuk jen po kliknutí na stránku. Proto: večer jednou klikni na „🔔 Zapnout alarm“
    // a stránka se pak už NEpřenačítá (tabulka se obnovuje na pozadí), takže alarm zůstane funkční celou noc.
    const BOT_SEL = '#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection';
    let audioCtx = null;
    let siren = null;          // { osc, gain, timer }
    let alarmReason = null;    // text, proč alarm zvoní
    let titleTimer = null;
    const baseTitle = document.title;

    function armAlarm() {
        try {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!audioCtx && AC) audioCtx = new AC();
            if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
        } catch (e) { /* nic */ }
        try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* nic */ }
        beep(0.6);   // krátký test – ať slyšíš, jak hlasité to je
        updateStatusButtons();
    }

    function beep(sec) {
        if (!audioCtx) return;
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'square'; o.frequency.value = 1000; g.gain.value = 0.8;
        o.connect(g); g.connect(audioCtx.destination);
        o.start(); o.stop(audioCtx.currentTime + sec);
    }

    function startAlarm(reason) {
        if (alarmReason === reason && (siren || titleTimer)) return;
        alarmReason = reason;
        console.warn('DK-Označení: ALARM – ' + reason);
        tgAlarm(reason);
        // siréna 700–1400 Hz, opakuje se, dokud ji nevypneš nebo dokud problém nezmizí
        if (audioCtx && !siren) {
            try {
                if (audioCtx.state === 'suspended') audioCtx.resume();
                const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
                osc.type = 'square'; gain.gain.value = 1;
                osc.connect(gain); gain.connect(audioCtx.destination);
                const sweep = () => {
                    const t = audioCtx.currentTime;
                    osc.frequency.cancelScheduledValues(t);
                    osc.frequency.setValueAtTime(700, t);
                    osc.frequency.linearRampToValueAtTime(1400, t + 0.5);
                    osc.frequency.linearRampToValueAtTime(700, t + 1);
                };
                sweep(); osc.start();
                siren = { osc, gain, timer: setInterval(sweep, 1000) };
            } catch (e) { /* nic */ }
        }
        try { if (navigator.vibrate) navigator.vibrate([800, 300, 800, 300, 800]); } catch (e) { /* nic */ }
        try {
            if (window.Notification && Notification.permission === 'granted') {
                new Notification('⚠️ Divoké kmeny', { body: reason, requireInteraction: true });
            }
        } catch (e) { /* nic */ }
        if (!titleTimer) {
            let on = false;
            titleTimer = setInterval(() => { on = !on; document.title = on ? '⚠️ ' + reason.toUpperCase() : baseTitle; }, 700);
        }
        updateStatusButtons();
    }

    function stopAlarm(keepReason) {
        if (siren) {
            clearInterval(siren.timer);
            try { siren.osc.stop(); } catch (e) { /* nic */ }
            siren = null;
        }
        if (!keepReason) {
            alarmReason = null;
            if (titleTimer) { clearInterval(titleTimer); titleTimer = null; document.title = baseTitle; }
        }
        updateStatusButtons();
    }

    function botVisible(doc) { return !!doc.querySelector(BOT_SEL); }

    function showStatus() {
        statusEl = document.createElement('div');
        statusEl.id = 'dk-countdown';
        statusEl.style.cssText =
            'position:fixed;bottom:10px;right:10px;background:rgba(20,0,0,0.88);color:#FFD700;' +
            'font-size:12px;font-family:monospace;padding:5px 8px;border-radius:4px;' +
            'z-index:99999;border:1px solid #8B0000;display:flex;gap:6px;align-items:center;';
        statusText = document.createElement('span');
        const mkBtn = (txt) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = txt;
            b.style.cssText = 'font:bold 11px monospace;padding:2px 6px;border-radius:3px;border:1px solid #FFD700;background:#5a0000;color:#FFD700;cursor:pointer';
            return b;
        };
        armBtn = mkBtn('🔔 Zapnout alarm');
        armBtn.onclick = armAlarm;
        muteBtn = mkBtn('🔕 Vypnout zvuk');
        muteBtn.onclick = () => stopAlarm(true);
        tgBtn = mkBtn('📨');
        tgBtn.onclick = tgPanel;
        statusEl.append(statusText, armBtn, muteBtn, tgBtn);
        document.body.appendChild(statusEl);
        updateStatusButtons();
    }

    function updateStatusButtons() {
        if (!statusEl) return;
        const armed = audioCtx && audioCtx.state !== 'closed';
        armBtn.textContent = armed ? '🔊 Test' : '🔔 Zapnout alarm';
        armBtn.title = armed ? 'Alarm je zapnutý – klik pustí krátký zkušební tón' : 'Klikni jednou před spaním – jinak prohlížeč zvuk nepustí';
        muteBtn.style.display = siren ? '' : 'none';
        if (tgBtn) { tgBtn.textContent = tgReady() ? '📨 ✓' : '📨'; tgBtn.title = tgReady() ? 'Zprávy na Telegram jsou zapnuté (klik = nastavení)' : 'Posílat zprávy na Telegram (ochrana proti botům, šlechta) – klik = nastavení'; }
        statusEl.style.background = alarmReason ? 'rgba(160,0,0,0.95)' : 'rgba(20,0,0,0.88)';
    }

    // obnovení bez přenačtení stránky: stáhne příchozí znovu a vymění jen tabulku
    async function refreshTable() {
        if (refreshing) return;
        refreshing = true;
        try {
            const r = await fetch(location.href, { credentials: 'same-origin', cache: 'no-store' });
            const html = await r.text();
            const doc = new DOMParser().parseFromString(html, 'text/html');
            // obsahová část stránky (s tabulkou příchozích, nebo hláškou „žádné příchozí útoky“)
            const fresh = doc.getElementById('content_value');
            if (botVisible(doc) || (!fresh && /ochrana proti bot|bot protection|captcha/i.test(html))) {
                startAlarm('Ochrana proti botům – odklikni ji!');
                failCount = 0;
                return;
            }
            if (!fresh) {
                // odhlášení (vypršelo přihlášení) – stránka hry se nevrátila
                if (!/game_data|TribalWars/.test(html) || /name="password"/i.test(html)) startAlarm('Odhlášeno ze hry – přihlas se znovu!');
                else if (++failCount >= 5) startAlarm('Příchozí útoky se nedaří obnovit');
                return;
            }
            failCount = 0;
            if (alarmReason) stopAlarm();   // vyřešeno -> alarm sám skončí
            const cur = document.getElementById('content_value');
            if (cur) {
                cur.innerHTML = fresh.innerHTML;
                // časovače „příchod za“ v nové tabulce rozběhnout (když to hra umí)
                try { if (window.Timing && window.Timing.tickHandlers && window.Timing.tickHandlers.timers) window.Timing.tickHandlers.timers.init(); } catch (e) { /* nic */ }
                safeProcess();
            } else {
                location.reload();
            }
        } catch (e) {
            if (++failCount >= 5) startAlarm('Příchozí útoky se nedaří obnovit (síť?)');
        } finally {
            refreshing = false;
        }
    }

    let botInDom = false;
    function tick() {
        try { tickInner(); } catch (e) { console.error('DK-Označení: chyba v časovači', e); }
        setTimeout(tick, 1000);
    }
    function tickInner() {
        // ochrana proti botům se může objevit i přímo na stránce (bez obnovení)
        const inDom = botVisible(document);
        if (inDom) startAlarm('Ochrana proti botům – odklikni ji!');
        else if (botInDom) nextRefreshAt = Date.now();   // právě zmizela ze stránky -> hned ověřit, že je vyřešená
        botInDom = inDom;

        const left = nextRefreshAt - Date.now();
        const tag = (alarmReason ? '⚠️ ' + alarmReason + ' | ' : '') + (lastError ? '❌ ' + lastError + ' | ' : '');
        if (left <= 0) {
            if (userIsBusy() && !alarmReason) {
                statusText.textContent = 'DK-Označení ' + VERSION + ' | refresh čeká (pracuješ)';
            } else {
                nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
                statusText.textContent = tag + 'DK-Označení ' + VERSION + ' | obnovuji…';
                refreshTable();
            }
        } else {
            const s = Math.ceil(left / 1000);
            statusText.textContent = tag + 'DK-Označení ' + VERSION + ' | Refresh za ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        }
    }

    // ============================================================
    //  START
    // ============================================================
    // stránka Přehledy → Příchod: i když zrovna žádné útoky nejsou (není tabulka)
    // a i když v adrese chybí „mode=incomings“ (hra si poslední záložku přehledů pamatuje sama)
    // ============================================================
    //  STRÁNKA „INFORMACE O VESNICI“ – seznam Příchozí u jedné vesnice
    // ============================================================
    // Tady se jen označují podpory mezi útoky vlaku (chyceno / málo jednotek). Nic se neobnovuje a alarm tu neběží.
    function isVillageInfoPage() {
        const qs = new URLSearchParams(location.search);
        return (qs.get('screen') || (window.game_data || {}).screen) === 'info_village';
    }
    // tabulka „Příchozí (N) | Příchod | Příchod v“
    function findVillageIncomingTable() {
        for (const table of document.querySelectorAll('table')) {
            const head = table.querySelector('tr');
            if (!head || head.closest('table') !== table) continue;
            const ths = [...head.cells].filter(c => c.tagName === 'TH').map(th => th.textContent.trim().toLowerCase());
            if (ths.length >= 3 && /^(příchozí|incoming)/.test(ths[0]) && ths.some(t => t === 'příchod' || t.startsWith('arrival'))) return table;
        }
        return null;
    }
    // vesnice, o které stránka je (souřadnice z tabulky s údaji, jinak z adresy)
    function villageInfoTarget() {
        const root = document.getElementById('content_value') || document.body;
        let coord = null;
        for (const td of root.querySelectorAll('td')) {
            const m = /^\s*(\d{1,3})\|(\d{1,3})\s*$/.exec(td.textContent);
            if (m) { coord = m[1] + '|' + m[2]; break; }
        }
        if (!coord) { const h = /(\d{1,3})[;|](\d{1,3})/.exec(decodeURIComponent(location.hash || '')); if (h) coord = h[1] + '|' + h[2]; }
        const h2 = root.querySelector('h2');
        const vid = new URLSearchParams(location.search).get('id');
        return { target: coord || 'vesnice', tname: h2 ? h2.textContent.trim() : '', vid: /^\d+$/.test(vid || '') ? vid : null };
    }
    function initVillageInfo() {
        const run = () => {
            try {
                const table = findVillageIncomingTable();
                if (table) markSnipes(table, findColumns(table), villageInfoTarget());
            } catch (e) { console.warn('DK-Označení: informace o vesnici –', e); }
        };
        rerunAll = run;
        run();
        setInterval(run, 5000);   // útoky a podpory postupně dopadají a ze seznamu mizí
    }

    window.__dkOznaceni._test = { tgSend, tgNobles, tgAlarm, tgCfg, tgSave, tgFindChat, tgPanel, startAlarm, incomingSupport, defenseHtml, defCache, defAutoOn, defAutoSet, defOnce: (ms) => { defOnceUntil = ms == null ? Date.now() + DEF_ONCE_MS : ms; }, setUnitCache: (o) => { unitCache = o; }, parsePlaceDefense, parseOverviewUnits, parseFlag, parseFlagFromEffects, parseWall, defDiag };

    function isIncomingsPage() {
        if (document.getElementById('incomings_table')) return true;
        const qs = new URLSearchParams(location.search);
        const gd = window.game_data || {};
        const screen = qs.get('screen') || gd.screen;
        if (screen !== 'overview_villages') return false;
        if (qs.get('mode') === 'incomings' || gd.mode === 'incomings') return true;
        // vybraná záložka v menu přehledů vede na příchozí
        const sel = document.querySelector('#overview_menu .selected a[href*="mode=incomings"], .modemenu .selected a[href*="mode=incomings"], td.selected a[href*="mode=incomings"]');
        return !!sel;
    }

    function init() {
        // informace o vesnici: jen označení podpor mezi útoky vlaku (bez obnovování a alarmu)
        if (!document.getElementById('incomings_table') && isVillageInfoPage()) { initVillageInfo(); return; }
        // jinak běží jen na přehledu příchozích – jinde nic nedělá a nic neobnovuje
        if (!isIncomingsPage()) {
            // z rychlé volby mimo Příchozí: otevřít Přehledy → Příchozí (tam je potřeba na skript kliknout znovu)
            if (!FROM_TM) {
                window.__dkOznaceni = null;
                const gd = window.game_data || {};
                if (!gd.village) { alert('Spusť to ve hře (Divoké kmeny).'); return; }
                const u = new URL('/game.php', location.origin);
                u.searchParams.set('village', gd.village.id);
                const t = new URLSearchParams(location.search).get('t');   // zástup
                if (t) u.searchParams.set('t', t);
                u.searchParams.set('screen', 'overview_villages');
                u.searchParams.set('mode', 'incomings');
                say('Označování běží na stránce Příchozí – otevírám ji. Tam klikni na skript ještě jednou.');
                setTimeout(() => { location.href = u.toString(); }, 900);
            }
            return;
        }
        if (!FROM_TM) say('Označování útoků spuštěno (běží, dokud stránku neopustíš).');

        // nejdřív stavové okénko a obnovování – ať běží, i kdyby označování narazilo na chybu
        showStatus();
        tick();
        loadUnitSpeeds().then(safeProcess, safeProcess);
        safeProcess(); // hned zobraz uložené odznaky

        let queued = false;
        new MutationObserver(muts => {
            const relevant = muts.some(m => {
                const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
                return t && !t.closest('#dk-countdown, .dk-badge, .dk-origin, #dk-origins, #dk-labelbtn, .dk-snipe, #dk-snipes, #dk-diag, #dk-tg') &&
                    ![...m.addedNodes, ...m.removedNodes].every(n => n.nodeType === 1 && (n.id === 'dk-origins' || n.id === 'dk-snipes' || n.classList.contains('dk-origin') || n.classList.contains('dk-badge') || n.classList.contains('dk-snipe')));
            });
            if (!relevant || queued) return;
            queued = true;
            setTimeout(() => { queued = false; safeProcess(); }, 300);
        }).observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
