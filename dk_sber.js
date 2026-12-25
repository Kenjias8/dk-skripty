// ==UserScript==
// @name         DK – Hromadný sběr
// @namespace    http://tampermonkey.net/
// @version      1.4
// @description  Hromadný sběr surovin: spočítá výpravy pro všechny vesnice (nebo jen pro vybranou skupinu) a pošle je na jedno kliknutí. Hlídá návrat výprav – až se vrátí, samo otevře okno, abys je poslal znovu. Funguje v Tampermonkey i z rychlé volby. Potřebuje prémiový účet (hromadný sběr).
// @match        https://*.divokekmeny.cz/game.php*
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==
//
// Z rychlé volby (i na telefonu):
//   javascript:$.getScript('https://kenjias8.github.io/dk-skripty/dk_sber.js');void(0);
//
// Výpočet vychází z postupu ve skriptu „Mass scavenging“ od Sophie „Shinko to Kuma“ (stejné vzorce hry a stejný požadavek na server).

(function () {
  'use strict';

  const FROM_TM = typeof GM_info !== 'undefined';   // spuštěno z Tampermonkey (běží na každé stránce hry a jen hlídá návrat)
  const gd = window.game_data;
  if (!gd || !gd.player) { if (!FROM_TM) alert('Spusť to ve hře (Divoké kmeny).'); return; }
  if (window.__dkSber && window.__dkSber.open) { if (!FROM_TM) window.__dkSber.open(); return; }

  // ================= NASTAVENÍ =================
  const VERSION = '1.4';
  const LS_KEY = 'dkSber_' + gd.world;          // nastavení
  const ST_KEY = 'dkSber_stav_' + gd.world;     // kdy se vrátí výpravy (pro hlídání návratu)
  const UNITS_ALL = ['spear', 'sword', 'axe', 'archer', 'light', 'marcher', 'heavy', 'knight'];
  const UNITS = Array.isArray(gd.units) && gd.units.length ? UNITS_ALL.filter(u => gd.units.includes(u)) : UNITS_ALL;
  const UNIT_NAME = { spear: 'Kopiník', sword: 'Šermíř', axe: 'Sekerník', archer: 'Lučištník', light: 'Lehká kavalerie', marcher: 'Lučištník na koni', heavy: 'Těžká kavalerie', knight: 'Paladin' };
  const UNIT_SHORT = { spear: 'kop', sword: 'meč', axe: 'sek', archer: 'luk', light: 'LK', marcher: 'LnK', heavy: 'TK', knight: 'pal' };
  const CARRY_DEF = { spear: 25, sword: 15, axe: 10, archer: 10, light: 80, marcher: 50, heavy: 50, knight: 100 };   // nosnost jednotky (když ji stránka neuvede)
  const POP = { spear: 1, sword: 1, axe: 1, archer: 1, light: 4, marcher: 5, heavy: 6, knight: 10 };
  const OFF_UNITS = ['axe', 'light', 'marcher'];
  const LOOT_DEF = { 1: 0.10, 2: 0.25, 3: 0.50, 4: 0.75 };
  const RES = ['wood', 'stone', 'iron'];
  const RES_NAME = { wood: 'dřeva', stone: 'hlíny', iron: 'železa' };
  const UNLOCK_USUAL = { 1: [25, 30, 25], 2: [250, 300, 250], 3: [1000, 1200, 1000], 4: [10000, 12000, 10000] };   // obvyklá cena odemčení (když ji stránka neuvede)
  const UNLOCK_VERIFY_MS = 2500;       // za jak dlouho po kliknutí na zámek se ověří, že se úroveň odemyká
  const DEFAULTS = {
    groups: [],         // zaškrtnuté skupiny vesnic ze hry (nic = všechny vesnice)
    off: [],            // vesnice vyřazené ze sběru (id)
    units: {},          // které jednotky posílat (chybí = ano)
    keep: {},           // kolik kterých jednotek nechat doma
    cats: { 1: true, 2: true, 3: true, 4: true },   // které úrovně sběru používat
    hoursOff: 4,        // na jak dlouho posílat útočné vesnice (h)
    hoursDef: 6,        // … obranné vesnice (h)
    groupsMode: 'only', // only = sbírá se jen ze zaškrtnutých skupin · except = ze všech kromě zaškrtnutých
    offGroup: 'auto',   // skupina útočných vesnic: 'auto' = skupina jménem OFF · 0 = poznat podle jednotek · jinak id skupiny
    defGroup: 'auto',   // skupina obranných vesnic: 'auto' = skupina jménem DEF · 0 = poznat podle jednotek · jinak id skupiny
    mode: 'balanced',   // když jednotky nestačí: balanced = rozdělit, ať všechny výpravy trvají stejně; high = napřed vyšší úrovně
    minPop: 10,         // menší výpravy (v obyvatelích) neposílat
    batch: 200,         // kolik výprav nejvýš v jednom požadavku
    pauseMin: 1,        // pauza mezi požadavky od … (s)
    pauseMax: 3,        // … do (s)
    watch: true,        // po návratu výprav samo otevřít okno
    openWhen: 'all',    // all = až se vrátí všechny výpravy, first = jakmile se vrátí první
    sound: true,        // při návratu pípnout
    notify: false,      // při návratu poslat oznámení systému (i když je prohlížeč na pozadí)
    pill: true,         // ukazovat malý odpočet vlevo dole
    vopen: true,        // tabulka vesnic rozbalená
  };
  const REQ_DELAY_MS = 250;
  const WATCH_LAG_MS = 3000;           // okno se otevře pár vteřin po návratu (ať hra stihne výpravu zapsat)
  const STALE_MS = 2 * 60 * 1000;      // starší údaje se před odesláním načtou znovu

  // ================= POMOCNÉ =================
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Math.round(n || 0).toLocaleString('cs-CZ');
  const pad = n => String(n).padStart(2, '0');
  const BOT_SEL = '#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection';
  const loadJSON = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const saveJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* nic */ } };
  const cfg = Object.assign({}, DEFAULTS, loadJSON(LS_KEY, {}));
  cfg.cats = Object.assign({ 1: true, 2: true, 3: true, 4: true }, cfg.cats || {});
  if (!Array.isArray(cfg.groups)) cfg.groups = [];
  if (+cfg.group > 0 && !cfg.groups.length) cfg.groups = [+cfg.group];   // starší verze uměla jen jednu skupinu
  delete cfg.group;
  cfg.units = cfg.units || {}; cfg.keep = cfg.keep || {}; cfg.off = Array.isArray(cfg.off) ? cfg.off : [];
  if (!['balanced', 'high'].includes(cfg.mode)) cfg.mode = 'balanced';
  if (cfg.groupsMode !== 'except') cfg.groupsMode = 'only';
  if (!['all', 'first'].includes(cfg.openWhen)) cfg.openWhen = 'all';
  const saveCfg = () => saveJSON(LS_KEY, cfg);
  const unitOn = (u) => (u === 'knight' ? cfg.units[u] === true : cfg.units[u] !== false);   // paladin jen když ho zaškrtneš
  const serverNow = () => { try { if (window.Timing && typeof window.Timing.getCurrentServerTime === 'function') return window.Timing.getCurrentServerTime(); } catch (e) { /* dál */ } return Date.now(); };
  // doba jako 3:58:07
  const hms = (sec) => { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 3600) + ':' + pad(Math.floor(sec / 60) % 60) + ':' + pad(sec % 60); };
  // místní čas jako 14:05:09 (zítra …)
  const clock = (ms) => { const d = new Date(ms), n = new Date(); const day = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(n.getFullYear(), n.getMonth(), n.getDate())) / 86400000);
    return (day === 1 ? 'zítra ' : day > 1 ? d.getDate() + '.' + (d.getMonth() + 1) + '. ' : '') + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };

  function gameUrl(params) {
    const u = new URL('/game.php', location.origin);
    u.searchParams.set('village', gd.village.id);
    const t = new URLSearchParams(location.search).get('t');   // zástup
    if (t) u.searchParams.set('t', t);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }
  async function fetchHtml(params) {
    const r = await fetch(gameUrl(params), { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = await r.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (doc.querySelector(BOT_SEL)) throw new Error('Hra ukázala ochranu proti botům – vyřeš ji ve hře a načti znovu.');
    return { html, doc };
  }

  // ================= NAČTENÍ STRÁNKY HROMADNÉHO SBĚRU =================
  // Data jsou ve skriptu stránky: new ScavengeMassScreen({úrovně sběru}, {jednotky}, …, [vesnice]);
  function splitArgs(src, start) {
    const args = [];
    let depth = 0, inStr = false, q = '', bs = false, cur = '';
    for (let i = start; i < src.length; i++) {
      const c = src[i];
      if (inStr) { cur += c; if (bs) bs = false; else if (c === '\\') bs = true; else if (c === q) inStr = false; continue; }
      if (c === '"' || c === "'") { inStr = true; q = c; cur += c; continue; }
      if (c === '}' || c === ']' || c === ')') { if (depth === 0) { args.push(cur.trim()); return args; } depth--; }
      if (c === '{' || c === '[' || c === '(') depth++;
      if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    return args;
  }
  function classify(vals) {
    let options = null, units = null, vils = null;
    for (const v of vals) {
      if (Array.isArray(v)) { if (!v.length ? !vils : (v[0] && v[0].village_id != null)) vils = v; continue; }
      if (!v || typeof v !== 'object') continue;
      const first = Object.values(v)[0];
      if (!first || typeof first !== 'object') continue;
      if ('duration_exponent' in first) options = v;
      else if ('carry' in first) units = v;
      else if ('village_id' in first) vils = Object.values(v);
    }
    return { options, units, vils };
  }
  function parseMass(doc) {
    const sc = [...doc.querySelectorAll('script')].map(s => s.textContent || '').find(t => /ScavengeMassScreen/.test(t));
    if (!sc) return null;
    const vals = [];
    const m = /new\s+ScavengeMassScreen\s*\(/.exec(sc);
    if (m) for (const a of splitArgs(sc, m.index + m[0].length)) { if (/^[\[{]/.test(a)) { try { vals.push(JSON.parse(a)); } catch (e) { /* jiný argument */ } } }
    let r = classify(vals);
    if (!r.options || !r.vils) {
      // záloha: řádek po řádku (tak to čte i původní skript od Sophie)
      for (const x of sc.match(/\{.*:\{.*:.*\}\}/g) || []) { try { vals.push(JSON.parse(x)); } catch (e) { try { vals.push(JSON.parse('[' + x + ']')); } catch (e2) { /* nic */ } } }
      r = classify(vals);
    }
    if (!r.options) return null;   // bez nastavení úrovní se nedá spočítat doba
    return { options: r.options, units: r.units, villages: r.vils || [] };
  }
  const lastPage = (doc) => { let mx = 0; for (const a of doc.querySelectorAll('a.paged-nav-item, .paged-nav-item a, a[href*="mode=scavenge_mass"][href*="page="]')) { const m = /[?&]page=(\d+)/.exec(a.getAttribute('href') || ''); if (m) mx = Math.max(mx, +m[1]); } return mx; };

  let world = null;       // { options: {1:{name,f,df,de,dis}}, carry: {jednotka: nosnost} }
  let villages = [];      // [{ id, name, x, y, home:{}, cf, rally, opts:{1:{locked, busyUntil}} }]
  let groups = [];        // [{ id, name }]
  let groupsNote = '';
  let loadedAt = 0;

  // cena odemčení ze stránky ({wood, stone, iron}); null = stránka ji neuvádí
  const costOf = (c) => (c && typeof c === 'object' && RES.every(r => +c[r] >= 0) && RES.some(r => +c[r] > 0) ? { wood: +c.wood, stone: +c.stone, iron: +c.iron } : null);
  function setWorld(p) {
    const options = {};
    for (const i of [1, 2, 3, 4]) {
      const o = (p.options && (p.options[i] || p.options[String(i)])) || {};
      options[i] = { name: o.name || ('Úroveň ' + i), f: +o.loot_factor > 0 ? +o.loot_factor : LOOT_DEF[i],
        df: +o.duration_factor > 0 ? +o.duration_factor : 1, de: +o.duration_exponent > 0 ? +o.duration_exponent : 0.45, dis: +o.duration_initial_seconds >= 0 ? +o.duration_initial_seconds : 1800, cost: costOf(o.unlock_cost) };
    }
    const carry = {};
    for (const u of UNITS) carry[u] = p.units && p.units[u] && +p.units[u].carry > 0 ? +p.units[u].carry : CARRY_DEF[u];
    world = { options, carry };
  }
  function normVillage(d) {
    const sn = serverNow();
    const cf = +d.unit_carry_factor > 0 ? +d.unit_carry_factor : 1;
    const opts = {};
    for (const i of [1, 2, 3, 4]) {
      const o = (d.options && (d.options[i] || d.options[String(i)])) || null;
      let busy = 0, approx = false;
      if (o && o.scavenging_squad) {
        const sq = o.scavenging_squad, rt = +sq.return_time || 0;
        if (rt > 0) busy = rt < 1e12 ? rt * 1000 : rt;
        else {   // hra čas návratu neuvedla → horní odhad (jako by výprava vyšla právě teď)
          let C = 0;
          for (const [u, n] of Object.entries(sq.unit_counts || {})) C += (+n || 0) * (world.carry[u] || CARRY_DEF[u] || 0) * cf;
          busy = sn + (C > 0 ? durOf(i, C) * 1000 : 3600000); approx = true;
        }
      }
      const ut = o ? +o.unlock_time || 0 : 0;
      opts[i] = { locked: !o || o.is_locked === true, busyUntil: busy, approx, unlockAt: ut > 0 ? (ut < 1e12 ? ut * 1000 : ut) : 0 };
    }
    const m = /\((\d{1,3})\|(\d{1,3})\)[^()]*$/.exec(d.village_name || '');
    return { id: +d.village_id, name: String(d.village_name || d.village_id).replace(/\s*\(\d{1,3}\|\d{1,3}\).*$/, ''), x: m ? +m[1] : null, y: m ? +m[2] : null,
      home: d.unit_counts_home || {}, cf, rally: d.has_rally_point !== false, opts,
      res: d.res && typeof d.res === 'object' ? d.res : null };
  }

  // seznam skupin: dotazem hry, záložně z odkazů na stránce
  const twCall = (method, screen, params, data) => new Promise((resolve, reject) => {
    try {
      const TW = window.TribalWars;
      if (method === 'get' && TW && typeof TW.get === 'function') TW.get(screen, params, resolve, (e) => reject(new Error((e && e.message) || 'chyba')));
      else if (method === 'post' && TW && typeof TW.post === 'function') TW.post(screen, params, data, resolve, (e) => reject(new Error((e && (e.message || e.error)) || 'chyba')));
      else reject(new Error('hra tuhle funkci nenabízí'));
    } catch (e) { reject(e); }
    setTimeout(() => reject(new Error('server neodpověděl')), 20000);
  });
  const cleanGroupName = (s) => String(s || '').replace(/\s+/g, ' ').replace(/^[\s\[>]+|[\s\]<]+$/g, '').trim();
  async function loadGroups(doc) {
    let list = [];
    try {
      const r = await twCall('get', 'groups', { mode: 'overview', ajax: 'load_group_menu' });
      const res = (r && (r.result || (r.response && r.response.result))) || [];
      list = res.filter(g => g && g.type !== 'separator' && +g.group_id > 0).map(g => ({ id: +g.group_id, name: cleanGroupName(g.name) }));
    } catch (e) { /* záloha níž */ }
    if (!list.length && doc) {
      const seen = new Set();
      for (const el of doc.querySelectorAll('[data-group-id], a[href*="group="]')) {
        const id = +(el.getAttribute('data-group-id') || (/[?&]group=(\d+)/.exec(el.getAttribute('href') || '') || [])[1] || 0);
        const name = cleanGroupName(el.textContent);
        if (!(id > 0) || seen.has(id) || !name) continue;
        seen.add(id); list.push({ id, name });
      }
    }
    groups = list;
    groupsNote = list.length ? '' : 'skupiny se nepodařilo načíst';
  }

  // id vesnic na stránce přehledu / hromadného sběru
  const idsFromDoc = (doc) => { const ids = new Set(); for (const el of doc.querySelectorAll('.quickedit-vn[data-id], [data-village-id]')) { const id = +(el.getAttribute('data-id') || el.getAttribute('data-village-id') || 0); if (id > 0) ids.add(id); } return ids; };
  const selectedGroup = (doc) => { const s = doc.querySelector('strong.group-menu-item[data-group-id], strong[data-group-id]'); return s ? +s.getAttribute('data-group-id') || 0 : -1; };   // -1 = stránka to neukazuje
  const origGroup = () => { const s = selectedGroup(document); return s >= 0 ? s : (+gd.group_id || 0); };
  let groupTouched = false;   // některý dotaz přepnul ve hře vybranou skupinu → po načtení ji vrátit

  async function loadMassPages(gid, onProgress) {
    const base = { screen: 'place', mode: 'scavenge_mass' };
    if (gid != null) { base.group = gid; if (gid !== origGroup()) groupTouched = true; }
    const { doc } = await fetchHtml({ ...base, page: 0 });
    const first = parseMass(doc);
    if (!first) throw new Error('Na stránce hromadného sběru jsem nenašel data. Hromadný sběr je jen s prémiovým účtem.');
    const list = first.villages.slice();
    const pages = lastPage(doc);
    for (let p = 1; p <= pages; p++) {
      onProgress && onProgress(`Načítám hromadný sběr… strana ${p + 1} z ${pages + 1}`);
      await sleep(REQ_DELAY_MS);
      const r = parseMass((await fetchHtml({ ...base, page: p })).doc);
      if (r) list.push(...r.villages);
    }
    const seen = new Set();
    return { first, doc, pages: pages + 1, list: list.filter(d => d && d.village_id != null && !seen.has(+d.village_id) && seen.add(+d.village_id)) };
  }

  // id vesnic jedné skupiny; null = nepodařilo se zjistit (pak se neposílá nic – nikdy se omylem nepošle ze všech)
  async function loadGroupVillages(id, all) {
    const byXY = new Map(all.filter(v => v.x != null).map(v => [v.x + '|' + v.y, v.id]));
    const known = new Set(all.map(v => v.id));
    // 1) dotaz hry (stejný jako v Balancu)
    try {
      const r = await twCall('post', 'groups', { ajax: 'load_villages_from_group' }, { group_id: id });
      const html = (r && (r.html || (r.response && r.response.html))) || '';
      if (html) {
        const ids = new Set();
        const doc = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
        for (const el of doc.querySelectorAll('a[href*="village="], [data-village-id]')) {
          const vid = +(el.getAttribute('data-village-id') || (/[?&]village=(\d+)/.exec(el.getAttribute('href') || '') || [])[1] || 0);
          if (vid > 0 && known.has(vid)) ids.add(vid);
        }
        for (const m of doc.body.textContent.matchAll(/(\d{1,3})\|(\d{1,3})/g)) { const vid = byXY.get(+m[1] + '|' + +m[2]); if (vid) ids.add(vid); }
        return ids;
      }
    } catch (e) { /* záloha níž */ }
    // 2) záloha: stránka hromadného sběru / přehled produkce přepnuté na tu skupinu.
    //    Výsledek beru, jen když stránka potvrdí vybranou skupinu, nebo ukáže míň vesnic než všechny.
    const accept = (ids, doc) => (selectedGroup(doc) === id || ids.size < all.length ? ids : null);
    try {
      const r = await loadMassPages(id);
      const ok = accept(new Set(r.list.map(d => +d.village_id)), r.doc);
      if (ok) return ok;
    } catch (e) { /* další záloha */ }
    try {
      groupTouched = true;
      const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'prod', group: id, page: -1 });
      const ids = idsFromDoc(doc);
      if (ids.size) { const ok = accept(new Set([...ids].filter(v => known.has(v))), doc); if (ok) return ok; }
    } catch (e) { /* nic */ }
    return null;
  }

  let allVils = [];                // všechny vesnice (bez ohledu na skupiny)
  const groupVils = new Map();     // id skupiny → Set id vesnic (null = nepodařilo se načíst)
  let allCount = 0, groupErr = '', shortKey = '', loadDiag = '';
  const selGroups = () => (cfg.groups || []).map(Number).filter(id => id > 0);
  async function restoreGroup(orig) {
    if (!groupTouched) return;
    groupTouched = false;
    try { await sleep(REQ_DELAY_MS); await fetchHtml({ screen: 'place', mode: 'scavenge_mass', group: orig, page: 0 }); } catch (e) { /* nic */ }
  }
  // dotáhne vesnice zaškrtnutých skupin, které ještě nejsou načtené
  // TYP VESNICE (off/def) se bere ze skupin ze hry – ne z toho, jaké jednotky jsou zrovna doma.
  // 'auto' = skupina, která se jmenuje OFF / DEF (nebo tak aspoň začíná); jinak skupina vybraná v nastavení.
  function typeGroup(kind) {
    const c = kind === 'off' ? cfg.offGroup : cfg.defGroup;
    if (c === 'auto' || c == null) {
      const re = kind === 'off' ? /^off/i : /^def/i, exact = kind === 'off' ? /^off$/i : /^def$/i;
      const g = groups.find(x => exact.test(x.name.trim())) || groups.find(x => re.test(x.name.trim()));
      return g ? g.id : 0;
    }
    return groups.some(g => g.id === +c) ? +c : 0;
  }
  // { type: 'off' | 'def' | '' , both } – '' = vesnice není v žádné z těch dvou skupin (pak se pozná podle jednotek)
  function groupType(v) {
    const o = groupVils.get(typeGroup('off')), d = groupVils.get(typeGroup('def'));
    const inO = !!(o && o.has(v.id)), inD = !!(d && d.has(v.id));
    return { type: inO ? 'off' : inD ? 'def' : '', both: inO && inD };
  }
  const neededGroups = () => [...new Set([...selGroups(), typeGroup('off'), typeGroup('def')].filter(id => id > 0))];
  async function fetchGroupSets(onProgress) {
    for (const id of neededGroups()) {
      if (groupVils.get(id)) continue;
      onProgress && onProgress('Načítám vesnice skupiny „' + ((groups.find(g => g.id === id) || {}).name || id) + '“…');
      groupVils.set(id, await loadGroupVillages(id, allVils));
      await sleep(REQ_DELAY_MS);
    }
  }
  // vybere vesnice podle zaškrtnutých skupin (víc skupin = dohromady); nic zaškrtnuto = všechny
  function applyGroups() {
    const sel = selGroups();
    groupErr = '';
    if (!sel.length) { villages = allVils; return; }
    const bad = sel.filter(id => !groupVils.get(id));
    if (bad.length) {
      villages = [];
      groupErr = 'Vesnice skupiny ' + bad.map(id => '„' + ((groups.find(g => g.id === id) || {}).name || id) + '“').join(', ') + ' se nepodařilo načíst, proto se neposílá nic. Zkus Načíst znovu, nebo skupinu odškrtni.';
      return;
    }
    const ids = new Set();
    for (const id of sel) for (const v of groupVils.get(id)) ids.add(v);
    villages = allVils.filter(v => (cfg.groupsMode === 'except' ? !ids.has(v.id) : ids.has(v.id)));
  }
  async function loadAll(onProgress) {
    const orig = origGroup();
    groupTouched = false;
    try {
      onProgress && onProgress('Načítám hromadný sběr…');
      // Vždy si výslovně říct o všechny vesnice (group=0) – jinak hra ukáže jen skupinu, kterou má zrovna vybranou.
      let r = await loadMassPages(0, onProgress);
      let list = r.list;
      // Hra ukázala míň vesnic, než máš → zkusit to znovu a výsledky spojit (naživo se stalo, že až druhé načtení ukázalo všechny).
      const total = +gd.player.villages || 0;
      if (total && list.length < total && shortKey !== total + ':' + list.length) {
        for (let k = 0; k < 2 && list.length < total; k++) {
          onProgress && onProgress(`Hra ukázala jen ${list.length} z ${total} vesnic – načítám znovu…`);
          await sleep(500);
          const r2 = await loadMassPages(0);
          const m = new Map(list.map(d => [+d.village_id, d]));
          for (const d of r2.list) m.set(+d.village_id, d);   // novější údaje mají přednost
          list = [...m.values()];
          r = r2;
        }
      }
      shortKey = total && list.length < total ? total + ':' + list.length : '';   // když opakování nepomohlo, příště se s ním nezdržovat
      const sg = selectedGroup(r.doc);
      loadDiag = `stran: ${r.pages}, stránka hlásí skupinu: ${sg < 0 ? 'neuvádí' : sg === 0 ? 'všechny' : sg}, ve hře bylo vybráno: ${orig || 'všechny'}`;
      setWorld(r.first);
      allVils = list.map(normVillage);
      allCount = allVils.length;
      groupVils.clear();
      await loadGroups(r.doc);
      if (groups.length) {   // skupiny, které už ve hře nejsou, zahodit
        const keep = selGroups().filter(id => groups.some(g => g.id === id));
        if (keep.length !== selGroups().length) { cfg.groups = keep; saveCfg(); }
      } else for (const id of selGroups()) groups.push({ id, name: 'skupina ' + id });
      await fetchGroupSets(onProgress);
      applyGroups();
    } finally {
      await restoreGroup(orig);
    }
    loadedAt = Date.now();
    saveState();
    return villages;
  }

  // ================= VÝPOČET =================
  // Hra: doba výpravy [s] = ((100 · (nosnost · koeficient úrovně)²) ^ exponent + počáteční doba) · činitel světa.
  // Zisk výpravy = nosnost · koeficient úrovně (10 / 25 / 50 / 75 %).
  const durOf = (i, C) => { const o = world.options[i]; return (Math.pow(100 * Math.pow(C * o.f, 2), o.de) + o.dis) * o.df; };
  // kolik nosnosti poslat na úroveň i, aby výprava trvala „hours“ hodin
  const needCarry = (i, hours) => { const o = world.options[i]; const x = hours * 3600 / o.df - o.dis; return x > 0 ? Math.sqrt(Math.pow(x, 1 / o.de) / 100) / o.f : 0; };

  function planVillage(v, offSet) {
    const out = { v, squads: [], note: '', type: groupType(v).type, typeBy: 'group' };
    if (offSet.has(v.id)) { out.note = 'vyřazená'; return out; }
    if (!v.rally) { out.note = 'nemá shromaždiště'; return out; }
    const usable = [1, 2, 3, 4].filter(i => !v.opts[i].locked);
    const free = usable.filter(i => cfg.cats[i] !== false && !v.opts[i].busyUntil);
    if (!usable.length) { out.note = 'sběr tu není odemčený – klikni na 🔒'; return out; }
    const units = UNITS.filter(unitOn);
    const cu = (u) => world.carry[u] * v.cf;
    const avail = {};
    let total = 0, offN = 0, defN = 0;
    for (const u of units) {
      avail[u] = Math.max(0, Math.floor((+v.home[u] || 0) - (+cfg.keep[u] || 0)));
      total += avail[u] * cu(u);
      if (OFF_UNITS.includes(u)) offN += avail[u] * POP[u]; else if (u !== 'knight') defN += avail[u] * POP[u];
    }
    const gt = groupType(v);
    out.type = gt.type || (offN > defN ? 'off' : 'def');
    out.typeBy = gt.type ? (gt.both ? 'both' : 'group') : 'units';   // odkud je typ: ze skupiny, nebo jen odhad podle jednotek
    if (!free.length) { out.note = usable.every(i => v.opts[i].busyUntil) ? '' : (usable.some(i => !v.opts[i].busyUntil) ? 'volné úrovně jsou v nastavení vypnuté' : ''); return out; }
    if (!(total > 0)) { out.note = 'žádné volné jednotky'; return out; }
    const hours = out.type === 'off' ? +cfg.hoursOff : +cfg.hoursDef;
    const need = {};
    let sumNeed = 0;
    for (const i of free) { need[i] = needCarry(i, hours); sumNeed += need[i]; }
    if (!(sumNeed > 0)) { out.note = 'doba sběru je moc krátká'; return out; }
    const popOf = (uc) => Object.entries(uc).reduce((s, [u, n]) => s + n * POP[u], 0);
    const build = (mode) => {
      const left = { ...avail }, sq = {};
      for (const i of free) sq[i] = {};
      // naplnit úroveň i do nosnosti cap (jednotky v pořadí z nastavení)
      const fill = (i, cap) => { let reach = cap; for (const u of units) { if (reach < cu(u)) continue; const n = Math.min(left[u], Math.floor(reach / cu(u))); if (n > 0) { sq[i][u] = n; left[u] -= n; reach -= n * cu(u); } } };
      if (total >= sumNeed || mode === 'high') { for (const i of free.slice().reverse()) fill(i, need[i]); }
      else { for (const i of free) for (const u of units) { const n = Math.floor(avail[u] * need[i] / sumNeed); if (n > 0) sq[i][u] = n; } }   // v poměru → všechny výpravy trvají stejně
      return sq;
    };
    let sq = build(cfg.mode);
    // vyrovnané rozdělení by u pár jednotek nadělalo výpravy pod minimum → radši naplnit vyšší úrovně
    if (cfg.mode !== 'high' && total < sumNeed && free.some(i => { const p = popOf(sq[i]); return p > 0 && p < cfg.minPop; })) sq = build('high');
    for (const i of free) {
      const uc = sq[i];
      const C = Object.entries(uc).reduce((s, [u, n]) => s + n * cu(u), 0);
      if (!(C > 0) || popOf(uc) < cfg.minPop) continue;
      out.squads.push({ vid: v.id, opt: i, units: uc, carry: C, dur: durOf(i, C), loot: C * world.options[i].f });
    }
    if (!out.squads.length) out.note = `málo jednotek (výprava by měla pod ${cfg.minPop} obyvatel)`;
    return out;
  }

  let plan = { rows: [], squads: [] };
  function computePlan() {
    if (!world) return { rows: [], squads: [] };
    const offSet = new Set(cfg.off.map(Number));
    const rows = villages.map(v => planVillage(v, offSet));
    return { rows, squads: rows.flatMap(r => r.squads) };
  }

  // ================= STAV VÝPRAV (pro hlídání návratu) =================
  function busyInfo() {
    const sn = serverNow();
    let first = 0, last = 0, n = 0, approx = false;
    for (const v of villages) for (const i of [1, 2, 3, 4]) { const b = v.opts[i].busyUntil; if (b > sn) { n++; first = first ? Math.min(first, b) : b; last = Math.max(last, b); if (v.opts[i].approx) approx = true; } }
    const toLocal = (b) => (b ? Date.now() + (b - sn) : 0);
    return { n, firstAt: toLocal(first), lastAt: toLocal(last), approx };
  }
  // uloží, kdy se výpravy vrátí; „notified“ = okno už se kvůli tomuhle návratu otevřelo
  function saveState() {
    const b = busyInfo();
    const old = loadJSON(ST_KEY, null);
    if (b.approx && old && old.n) { const now = Date.now(); for (const k of ['firstAt', 'lastAt']) if (old[k] > now && b[k] > old[k]) b[k] = old[k]; }
    const same = old && Math.abs((old.lastAt || 0) - b.lastAt) < 5000 && Math.abs((old.firstAt || 0) - b.firstAt) < 5000;
    saveJSON(ST_KEY, { n: b.n, firstAt: b.firstAt, lastAt: b.lastAt, groups: selGroups(), at: Date.now(), notified: same ? !!old.notified : false });
  }
  const watchTarget = (st) => (st ? (cfg.openWhen === 'first' ? st.firstAt : st.lastAt) || 0 : 0);

  // ================= ODESLÁNÍ =================
  const toRequest = (s) => ({ village_id: s.vid, candidate_squad: { unit_counts: s.units, carry_max: 9999999999 }, option_id: s.opt, use_premium: false });
  let lastResult = null;   // výsledek posledního odeslání (pro souhrn)

  async function sendAll() {
    if (busy) return;
    busy = true; sending = true; updateButtons();
    try {
      if (Date.now() - loadedAt > STALE_MS) { setStatus('Údaje jsou starší – načítám znovu…'); await loadAll(setStatus); plan = computePlan(); renderGroups(); render(); }
      const todo = plan.squads.slice();
      if (!todo.length) { setStatus('Není co poslat.'); return; }
      const errors = [];
      let posted = 0;
      for (let i = 0; i < todo.length; i += Math.max(1, cfg.batch)) {
        const part = todo.slice(i, i + Math.max(1, cfg.batch));
        if (i > 0) { const p = (cfg.pauseMin + Math.random() * Math.max(0, cfg.pauseMax - cfg.pauseMin)) * 1000; setStatus(`Pauza ${Math.round(p / 1000)} s…`); await sleep(p); }
        setStatus(`Posílám výpravy ${i + 1}–${i + part.length} z ${todo.length}…`);
        try {
          const r = await twCall('post', 'scavenge_api', { ajaxaction: 'send_squads' }, { squad_requests: part.map(toRequest) });
          posted += part.length;
          const resp = (r && (r.squad_responses || (r.response && r.response.squad_responses))) || [];
          for (const x of resp) if (x && x.success === false) errors.push(String(x.error || 'server výpravu odmítl'));
        } catch (e) { errors.push(e.message); }
      }
      // OVĚŘENÍ: načíst stránku znovu a podívat se, které výpravy opravdu běží
      setStatus('Ověřuji, že výpravy odešly…');
      await sleep(600);
      await loadAll();
      const byId = new Map(villages.map(v => [v.id, v]));
      let okN = 0;
      const failed = [];
      for (const s of todo) { const v = byId.get(s.vid); if (v && v.opts[s.opt].busyUntil) okN++; else failed.push(s); }
      lastResult = { at: Date.now(), sent: todo.length, ok: okN, failed, errors: [...new Set(errors)].slice(0, 4), loot: todo.filter(s => !failed.includes(s)).reduce((a, s) => a + s.loot, 0) };
      plan = computePlan();
      const b = busyInfo();
      setStatus(okN === todo.length ? `✅ Odesláno ${okN} výprav. Poslední se vrátí v ${clock(b.lastAt)}.` : `⚠️ Odešlo ${okN} z ${todo.length} výprav.`);
      try { if (window.UI && okN) window.UI.SuccessMessage(`Sběr: odesláno ${okN} výprav`, 2500); } catch (e) { /* nic */ }
    } catch (e) {
      setStatus('⚠️ ' + e.message);
    } finally {
      busy = false; sending = false;
      render();
    }
  }

  // ================= ODEMYKÁNÍ ÚROVNÍ =================
  // Jedno kliknutí na zámek = jeden požadavek hře (stejný, jaký pošle tlačítko „Odemknout“ na stránce sběru).
  const pendingUnlock = new Map();   // "vesnice:úroveň" → { vid, i, name, okAt }
  let verifyTimer = null, sending = false;
  const costTxt = (c) => RES.map(r => fmt(c[r]) + ' ' + RES_NAME[r]).join(', ');
  const unlockCost = (i) => (world.options[i].cost ? { c: world.options[i].cost, exact: true } : { c: { wood: UNLOCK_USUAL[i][0], stone: UNLOCK_USUAL[i][1], iron: UNLOCK_USUAL[i][2] }, exact: false });
  const lacks = (v, c) => (v.res ? RES.filter(r => (+v.res[r] || 0) < c[r]) : []);
  async function unlock(vid, i) {
    const v = villages.find(x => x.id === vid), key = vid + ':' + i;
    if (!v || !world || !v.opts[i] || !v.opts[i].locked || v.opts[i].unlockAt || pendingUnlock.has(key)) return;
    if (sending) { setStatus('Počkej, až doběhne odesílání výprav.'); return; }
    const { c, exact } = unlockCost(i), miss = lacks(v, c);
    if (exact && miss.length) { setStatus(`⚠️ ${v.name}: na odemčení „${world.options[i].name}“ chybí suroviny (stojí ${costTxt(c)}).`); return; }
    pendingUnlock.set(key, { vid, i, name: v.name, okAt: 0 });
    render();
    try {
      await twCall('post', 'scavenge_api', { ajaxaction: 'start_unlock' }, { village_id: vid, option_id: i });
      pendingUnlock.get(key).okAt = Date.now();
      setStatus(`${v.name}: odemčení „${world.options[i].name}“ odesláno, ověřuji…`);
    } catch (e) {
      pendingUnlock.delete(key);
      setStatus(`⚠️ ${v.name}: odemčení „${world.options[i].name}“ se nepovedlo – ${e.message}`);
      render();
      return;
    }
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(verifyUnlocks, UNLOCK_VERIFY_MS);   // víc kliknutí po sobě se ověří najednou
  }
  // načte stránku znovu a podívá se, jestli se úrovně opravdu odemykají
  async function verifyUnlocks() {
    clearTimeout(verifyTimer);
    if (busy) { verifyTimer = setTimeout(verifyUnlocks, 1000); return; }
    const start = Date.now();
    await reload();
    const okL = [], bad = [];
    for (const [key, p] of [...pendingUnlock]) {
      if (!p.okAt || p.okAt > start) continue;
      pendingUnlock.delete(key);
      const v = allVils.find(x => x.id === p.vid), o = v && v.opts[p.i];
      (o && (!o.locked || o.unlockAt) ? okL : bad).push(p);
    }
    if (okL.length || bad.length) {
      setStatus((okL.length ? `✅ Odemyká se: ${okL.length}× ` : '') + (bad.length ? `⚠️ Hra odemčení nepotvrdila (${bad.map(p => p.name + ' – ' + world.options[p.i].name).join(', ')}) – nejspíš chybí suroviny, nebo je potřeba napřed odemknout nižší úroveň.` : ''));
      try { if (window.UI && okL.length) window.UI.SuccessMessage(`Sběr: odemyká se ${okL.length} úrovní`, 2500); } catch (e) { /* nic */ }
    }
    render();
    if (pendingUnlock.size) verifyTimer = setTimeout(verifyUnlocks, UNLOCK_VERIFY_MS);
  }

  // ================= UI =================
  let ui = null, busy = false;
  function injectStyles() {
    const st = document.createElement('style');
    st.textContent = `
      #dksb{position:fixed;inset:4vh 3vw;z-index:100001;background:#f4e4bc;border:2px solid #7d510f;border-radius:8px;display:none;flex-direction:column;
        font:13px Verdana,Arial,sans-serif;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #dksb select{max-width:100%}
      #dksb .opts label{max-width:100%}
      #dksb .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#c1a264;border-bottom:1px solid #7d510f;border-radius:6px 6px 0 0}
      #dksb .hd b{flex:1;font-size:15px}
      #dksb .bd{flex:1;overflow:auto;padding:8px 10px}
      #dksb .row2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
      #dksb input[type=number]{font-size:14px;padding:3px}
      #dksb .btn{font-size:13px;padding:5px 10px}
      #dksb .big{font-size:16px !important;padding:10px 18px !important;font-weight:bold}
      #dksb .opts{background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:6px 8px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:6px 14px}
      #dksb .sum{background:#fff8e6;border:1px solid #c1a264;border-radius:4px;padding:6px 8px;margin-bottom:8px}
      #dksb .o{color:#6b5a3a;font-size:11px}
      #dksb .warn{color:#8b0000}
      #dksb .why{color:#8b0000;font-size:11px;white-space:normal}
      #dksb b.good{color:#1d6b1d}
      #dksb b.bad{color:#b35a00}
      #dksb td.note{white-space:normal;font-size:11px;color:#6b3a00;min-width:150px;max-width:340px}
      #dksb details{margin-bottom:8px}
      #dksb summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dksb table{width:100%;border-collapse:collapse}
      #dksb th{background:#c1a264;padding:4px;text-align:left;white-space:nowrap}
      #dksb td{padding:4px;border-bottom:1px solid #e3d3a6;white-space:nowrap}
      #dksb td.n{text-align:right}
      #dksb tr.off td{opacity:.45}
      #dksb tr.ok td{background:#d8f0c8}
      #dksb tr.err td{background:#f6d0c8}
      #dksb tr.next td{outline:2px solid #2e7d32;outline-offset:-2px}
      #dksb .bar{display:inline-block;width:56px;height:8px;background:#e3d3a6;border-radius:2px;vertical-align:middle;overflow:hidden;margin-right:3px}
      #dksb .bar i{display:block;height:100%}
      #dksb .ic{display:inline-block;width:12px;height:12px;vertical-align:middle;margin:0 2px 0 4px;border-radius:2px}
      #dksb .ft{padding:8px 10px;border-top:1px solid #7d510f;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#ead6a6;border-radius:0 0 6px 6px}
      #dksb .ft .st{flex:1;min-width:160px}
      #dksb .lk{padding:0 7px !important;font-size:13px !important;line-height:20px;cursor:pointer}
      #dksb .lk.no{opacity:.45}
      #dksb .optbox{margin-bottom:8px;background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:2px 8px}
      #dksb .optbox > summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dksb .optbox .opts{border:none;background:none;padding:4px 0;margin:0}
      @media (max-width:700px){
        #dksb{inset:0;border-radius:0;font-size:12px}
        /* tlačítka hned pod nadpisem – dole je překrývá lišta aplikace (Menu / Hra / Mapa / Účet) */
        #dksb .hd{order:-2;padding:6px 8px}
        #dksb .ft{order:-1;border-top:none;border-bottom:1px solid #7d510f;border-radius:0;padding:6px 8px;gap:6px}
        #dksb .ft .st{flex-basis:100%;order:3;font-size:11px;min-width:0}
        #dksb .big{flex:1 1 0;width:auto;font-size:14px !important;padding:8px 6px !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #dksb .bd{padding:6px 8px 120px}
        #dksb .btn{font-size:12px;padding:4px 8px}
        #dksb table,#dksb thead,#dksb tbody,#dksb tr{display:block;width:auto}
        #dksb thead{display:none}
        #dksb tr{border:1px solid #e3d3a6;border-radius:6px;margin-bottom:4px;padding:3px 6px;background:#fff8e6}
        /* buňky vedle sebe -> karta má 2–3 řádky místo 6 */
        #dksb td{display:inline-block;border:none;padding:1px 8px 1px 0;white-space:nowrap;vertical-align:middle}
        #dksb td.n{text-align:left}
        #dksb td.note{display:block;max-width:none;min-width:0}
        #dksb td.note:empty{display:none}
        #dksb td[data-l]::before{content:attr(data-l) ': ';color:#6b5a3a;font-size:10px}
        #dksb td:last-child .btn{padding:3px 10px}
        #dksb .sum{padding:4px 6px;font-size:12px}
        #dksb .sum .o{display:none}
      }`;
    document.head.appendChild(st);
  }
  const setStatus = t => { if (ui) ui.q('[data-st]').textContent = t; };

  function build() {
    injectStyles();
    const w = document.createElement('div');
    w.id = 'dksb';
    w.innerHTML = `
      <div class="hd"><b>🧺 Hromadný sběr <span style="font-weight:normal;font-size:11px;opacity:.7">${VERSION}</span></b><button type="button" class="btn" data-close>✖</button></div>
      <div class="bd">
        <details class="optbox"><summary>⚙️ Nastavení</summary>
          <div class="opts" data-units></div>
          <div class="opts" data-cats></div>
          <div class="opts">
            <b style="flex-basis:100%">Která vesnice je útočná a která obranná (podle toho se bere doba sběru)</b>
            <label title="Vesnice z téhle skupiny jsou útočné. „automaticky“ = skupina, která se ve hře jmenuje OFF. „podle jednotek“ = odhad z toho, co je zrovna doma.">Útočné = skupina <select data-offg></select></label>
            <label title="Vesnice z téhle skupiny jsou obranné. „automaticky“ = skupina, která se ve hře jmenuje DEF.">Obranné = skupina <select data-defg></select></label>
            <span class="o" data-typenote></span>
          </div>
          <div class="opts">
            <label title="Na jak dlouho posílat útočné vesnice.">Doba sběru – útočné vesnice <input type="number" data-hoff min="0.5" max="48" step="0.5" style="width:60px"> h</label>
            <label title="Na jak dlouho posílat vesnice, kde převažují obranné jednotky.">obranné vesnice <input type="number" data-hdef min="0.5" max="48" step="0.5" style="width:60px"> h</label>
            <label title="Co dělat, když jednotky nestačí na plnou dobu ve všech úrovních. Rovnoměrně: rozdělí je tak, aby všechny výpravy trvaly stejně dlouho (a vrátily se dřív). Vyšší úrovně: napřed naplní nejvýnosnější úrovně na plnou dobu.">Když jednotky nestačí <select data-mode><option value="balanced">rozdělit rovnoměrně</option><option value="high">napřed vyšší úrovně</option></select></label>
          </div>
          <div class="opts">
            <label title="Až se výpravy vrátí, okno se samo otevře a načte nový plán – stačí kliknout na Poslat vše. Funguje, když skript běží v Tampermonkey a máš otevřenou aspoň jednu stránku hry."><input type="checkbox" data-watch> Po návratu sběru samo otevřít okno</label>
            <label>– <select data-openwhen><option value="all">až se vrátí všechny výpravy</option><option value="first">jakmile se vrátí první</option></select></label>
            <label><input type="checkbox" data-sound> pípnout</label>
            <label title="Oznámení systému se ukáže, i když je prohlížeč na pozadí. Prohlížeč se tě napřed zeptá na povolení."><input type="checkbox" data-notify> oznámení i mimo prohlížeč</label>
            <label title="Malý odpočet do návratu vlevo dole na každé stránce hry (kliknutím otevřeš okno)."><input type="checkbox" data-pill> odpočet vlevo dole</label>
          </div>
        </details>
        <div class="row2">
          <span data-grow style="display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center"></span>
          <button type="button" class="btn" data-load>🔄 Načíst znovu</button>
        </div>
        <div class="sum" data-sum>Načítám…</div>
        <details data-vbox${cfg.vopen !== false ? ' open' : ''}><summary data-vsum>Vesnice</summary>
          <div data-vlist></div></details>
      </div>
      <div class="ft">
        <span class="st" data-st></span>
        <button type="button" class="btn big" data-sendall>⏩ Poslat vše</button>
      </div>`;
    document.body.appendChild(w);
    ui = { w, q: s => w.querySelector(s) };
    ui.q('[data-close]').onclick = () => { w.style.display = 'none'; };
    ui.q('[data-load]').onclick = () => reload();
    ui.q('[data-sendall]').onclick = () => sendAll();
    const num = (sel, key, lo, hi, dec) => { const el = ui.q(sel); el.value = cfg[key]; el.onchange = () => { let v = Number(String(el.value).replace(',', '.')); if (!isFinite(v)) v = DEFAULTS[key]; v = Math.max(lo, Math.min(hi, dec ? Math.round(v * 100) / 100 : Math.round(v))); cfg[key] = v; el.value = v; saveCfg(); replan(); }; };
    num('[data-hoff]', 'hoursOff', 0.1, 72, true);
    num('[data-hdef]', 'hoursDef', 0.1, 72, true);
    const sel = (s, key, after) => { const el = ui.q(s); el.value = cfg[key]; el.onchange = () => { cfg[key] = el.value; saveCfg(); after && after(); }; };
    sel('[data-mode]', 'mode', replan);
    sel('[data-openwhen]', 'openWhen', tick);
    const chk = (s, key, after) => { const el = ui.q(s); el.checked = !!cfg[key]; el.onchange = () => { cfg[key] = el.checked; saveCfg(); after && after(el); }; };
    chk('[data-watch]', 'watch', tick);
    chk('[data-sound]', 'sound', (el) => { if (el.checked) beep(1); });
    chk('[data-pill]', 'pill', tick);
    chk('[data-notify]', 'notify', (el) => {
      if (!el.checked) return;
      try { if (!('Notification' in window)) { el.checked = false; cfg.notify = false; saveCfg(); setStatus('Tenhle prohlížeč oznámení neumí.'); return; }
        if (Notification.permission !== 'granted') Notification.requestPermission().then(p => { if (p !== 'granted') { el.checked = false; cfg.notify = false; saveCfg(); setStatus('Oznámení nejsou v prohlížeči povolená.'); } });
      } catch (e) { /* nic */ }
    });
    const vbox = ui.q('[data-vbox]');
    vbox.addEventListener('toggle', () => { if (cfg.vopen !== vbox.open) { cfg.vopen = vbox.open; saveCfg(); } });
  }

  // nastavení jednotek a úrovní (kreslí se po načtení – názvy úrovní jsou ze hry)
  function renderSettings() {
    const ub = ui.q('[data-units]');
    ub.innerHTML = '<b style="flex-basis:100%">Jednotky na sběr (zaškrtni, které posílat; číslo = kolik jich nechat doma)</b>' +
      UNITS.map(u => `<label style="white-space:nowrap" title="${UNIT_NAME[u]} – nosnost ${world ? world.carry[u] : CARRY_DEF[u]}"><input type="checkbox" data-u="${u}"${unitOn(u) ? ' checked' : ''}> ${UNIT_NAME[u]} <input type="number" data-k="${u}" min="0" step="50" value="${+cfg.keep[u] || 0}" style="width:64px" title="Kolik jich nechat doma"></label>`).join('');
    ub.querySelectorAll('[data-u]').forEach(cb => { cb.onchange = () => { cfg.units[cb.dataset.u] = cb.checked; saveCfg(); replan(); }; });
    ub.querySelectorAll('[data-k]').forEach(inp => { inp.onchange = () => { cfg.keep[inp.dataset.k] = Math.max(0, Math.round(+inp.value || 0)); inp.value = cfg.keep[inp.dataset.k]; saveCfg(); replan(); }; });
    const cb = ui.q('[data-cats]');
    cb.innerHTML = '<b style="flex-basis:100%">Úrovně sběru</b>' + [1, 2, 3, 4].map(i => `<label style="white-space:nowrap"><input type="checkbox" data-c="${i}"${cfg.cats[i] !== false ? ' checked' : ''}> ${esc(world ? world.options[i].name : 'Úroveň ' + i)} <span class="o">(${Math.round((world ? world.options[i].f : LOOT_DEF[i]) * 100)} %)</span></label>`).join('');
    cb.querySelectorAll('[data-c]').forEach(c => { c.onchange = () => { cfg.cats[c.dataset.c] = c.checked; saveCfg(); replan(); }; });
    // výběr skupin pro typ vesnice
    for (const kind of ['off', 'def']) {
      const key = kind + 'Group', el = ui.q(`[data-${kind}g]`), auto = groups.find(g => (kind === 'off' ? /^off/i : /^def/i).test(g.name.trim()));
      el.innerHTML = `<option value="auto">automaticky${auto ? ' („' + esc((groups.find(g => g.id === typeGroup(kind) && (cfg[key] === 'auto' || cfg[key] == null)) || auto).name) + '“)' : ' (nenašel jsem)'}</option><option value="0">podle jednotek doma</option>` + groups.map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
      el.value = cfg[key] === 'auto' || cfg[key] == null ? 'auto' : String(+cfg[key] || 0);
      if (!el.value) el.value = 'auto';
      el.onchange = () => { cfg[key] = el.value === 'auto' ? 'auto' : +el.value || 0; saveCfg(); changeGroups(); };
    }
    renderTypeNote();
    renderGroups();
  }
  function renderTypeNote() {
    if (!ui) return;
    const part = (kind) => { const id = typeGroup(kind), st = groupVils.get(id); return id ? `${kind} = „${(groups.find(g => g.id === id) || {}).name}“${st ? ' (' + allVils.filter(v => st.has(v.id)).length + ')' : groupVils.has(id) ? ' (nepodařilo se načíst → podle jednotek)' : ''}` : `${kind} = podle jednotek doma`; };
    const noG = allVils.filter(v => !groupType(v).type).length;
    ui.q('[data-typenote]').textContent = world ? `Teď: ${part('off')}, ${part('def')}.` + (noG && (typeGroup('off') || typeGroup('def')) ? ` ${noG} vesnic není ani v jedné skupině – u nich se typ odhadne podle jednotek (v tabulce „?“).` : '') : '';
  }
  // skupiny vedle sebe (jako v Balancu): nic zaškrtnuto = všechny vesnice, víc skupin = dohromady
  function renderGroups() {
    if (!ui) return;
    const el = ui.q('[data-grow]');
    const on = new Set(selGroups());
    const mine = new Set(allVils.map(v => v.id));
    el.innerHTML = '<b title="Sběr se pošle jen z vesnic zaškrtnutých skupin (skupiny ze hry). Víc zaškrtnutých skupin se sečte. Když není zaškrtnutá žádná, posílá se ze všech vesnic.">Skupiny:</b> ' +
      `<label style="white-space:nowrap"><input type="checkbox" data-gall${on.size ? '' : ' checked'}> všechny vesnice</label> ` +
      groups.map(g => {
        const st = groupVils.get(g.id);
        return `<label style="white-space:nowrap"><input type="checkbox" data-gid="${g.id}"${on.has(g.id) ? ' checked' : ''}> ${esc(g.name)}` +
          (on.has(g.id) ? (st ? ` <span class="o">(${[...st].filter(id => mine.has(id)).length})</span>` : groupVils.has(g.id) ? ' <span class="warn">(nenačteno)</span>' : '') : '') + '</label>';
      }).join(' ') +
      (groups.length ? ` <label title="Co znamená zaškrtnutá skupina: buď se sbírá jen z jejích vesnic, nebo se z nich naopak nesbírá (třeba OFF před akcí).">zaškrtnuté: <select data-gmode><option value="only">jen z nich se sbírá</option><option value="except">z nich se nesbírá</option></select></label>` : '') +
      (groupsNote ? ` <span class="o">${esc(groupsNote)}</span>` : '');
    const gm = el.querySelector('[data-gmode]');
    if (gm) { gm.value = cfg.groupsMode; gm.onchange = () => { cfg.groupsMode = gm.value === 'except' ? 'except' : 'only'; saveCfg(); if (selGroups().length) changeGroups(); }; }
    const all = el.querySelector('[data-gall]');
    all.onchange = () => { if (!selGroups().length) { all.checked = true; return; } cfg.groups = []; saveCfg(); changeGroups(); };
    el.querySelectorAll('[data-gid]').forEach(cb => {
      cb.onchange = () => { const st = new Set(selGroups()); if (cb.checked) st.add(+cb.dataset.gid); else st.delete(+cb.dataset.gid); cfg.groups = [...st]; saveCfg(); all.checked = !st.size; changeGroups(); };
    });
  }
  // změna zaškrtnutých skupin: vesnice už načtené jsou, stačí dotáhnout členy skupiny
  let groupsDirty = false;
  async function changeGroups() {
    if (busy) { groupsDirty = true; return; }
    if (!world || Date.now() - loadedAt > STALE_MS) { reload(); return; }
    busy = true; updateButtons();
    const orig = origGroup();
    try {
      groupTouched = false;
      try { await fetchGroupSets(setStatus); } finally { await restoreGroup(orig); }
      applyGroups();
      saveState();
      plan = computePlan();
      setStatus(`Načteno ${villages.length} vesnic.`);
    } catch (e) {
      setStatus('⚠️ ' + e.message);
    } finally {
      busy = false;
      renderGroups(); renderTypeNote();
      render();
      if (groupsDirty) { groupsDirty = false; changeGroups(); }
    }
  }

  async function reload() {
    if (busy) return;
    busy = true; updateButtons();
    try {
      await loadAll(setStatus);
      plan = computePlan();
      renderSettings();
      setStatus(`Načteno ${villages.length} vesnic.`);
    } catch (e) {
      setStatus('⚠️ ' + e.message);
    } finally {
      busy = false;
      render();
      if (groupsDirty) { groupsDirty = false; changeGroups(); }
    }
  }
  function replan() { plan = computePlan(); render(); }

  const unitsTxt = (uc) => UNITS.filter(u => uc[u]).map(u => `${fmt(uc[u])} ${UNIT_SHORT[u]}`).join(', ');

  function render() {
    if (!ui) return;
    updateButtons();
    const sumEl = ui.q('[data-sum]'), vlist = ui.q('[data-vlist]');
    if (!world) { sumEl.textContent = busy ? 'Načítám…' : 'Klikni na „Načíst znovu“.'; vlist.innerHTML = ''; return; }
    const sn = serverNow(), b = busyInfo();
    const withPlan = plan.rows.filter(r => r.squads.length).length;
    const loot = plan.squads.reduce((a, s) => a + s.loot, 0);
    const gNames = selGroups().map(id => (groups.find(g => g.id === id) || {}).name || ('skupina ' + id));
    const lr = lastResult && Date.now() - lastResult.at < 10 * 60000 ? lastResult : null;
    const total = +gd.player.villages || 0;
    sumEl.innerHTML =
      (groupErr ? `<div class="warn"><b>⛔ ${esc(groupErr)}</b></div>` : '') +
      (total && allCount < total ? `<div class="warn">⚠️ Hra mi ani na opakovaný pokus neukázala všechny vesnice – jen ${allCount} z ${total}. Zkus Načíst znovu; když to nepomůže, přepni ve hře skupinu na „Všechny“. <span class="o">(${esc(loadDiag)})</span></div>` : '') +
      (lr ? (lr.ok === lr.sent
        ? `<div style="color:#1d6b1d"><b>✅ Odesláno ${lr.ok} výprav</b> (ověřeno na stránce sběru), čekaný zisk ≈ ${fmt(lr.loot)} surovin.</div>`
        : `<div class="warn"><b>⚠️ Odešlo jen ${lr.ok} z ${lr.sent} výprav.</b> ${lr.errors.length ? 'Hra hlásí: ' + lr.errors.map(esc).join(' · ') + '. ' : ''}Zbylé jsou znovu v plánu – zkus Poslat vše ještě jednou.</div>`) : '') +
      `Vesnic: <b>${villages.length}</b>${gNames.length ? ` (${cfg.groupsMode === 'except' ? (gNames.length > 1 ? 'všechny kromě skupin' : 'všechny kromě skupiny') : (gNames.length > 1 ? 'skupiny' : 'skupina')} ${gNames.map(n => '<b>' + esc(n) + '</b>').join(' + ')})` : ''} · připraveno <b>${plan.squads.length}</b> výprav z <b>${withPlan}</b> vesnic` +
      (plan.squads.length ? ` · čekaný zisk ≈ <b>${fmt(loot)}</b> surovin` : '') + '<br>' +
      (b.n ? `⏳ Na sběru je teď <b>${b.n}</b> výprav – první se vrátí v <b>${clock(b.firstAt)}</b>, poslední v <b>${clock(b.lastAt)}</b> (za ${hms((b.lastAt - Date.now()) / 1000)})${b.approx ? ' – hra čas návratu neuvádí, je to horní odhad' : ''}.` : 'Na sběru teď není žádná výprava.') +
      (!plan.squads.length && !b.n && !groupErr ? '<div class="warn">Není co poslat – důvod je u každé vesnice v poznámce.</div>' : '') +
      (cfg.watch ? `<div class="o">Až se ${cfg.openWhen === 'first' ? 'vrátí první výprava' : 'vrátí všechny výpravy'}, okno se samo otevře${FROM_TM ? '' : ' (to funguje, jen když skript běží v Tampermonkey; z rychlé volby vydrží jen do přechodu na jinou stránku)'}.</div>` : '');
    ui.q('[data-vsum]').textContent = `Vesnice (${villages.length}) – co se pošle na kterou úroveň`;
    const offSet = new Set(cfg.off.map(Number));
    const cell = (r, i) => {
      const o = r.v.opts[i];
      if (o.locked) {
        const key = r.v.id + ':' + i;
        if (pendingUnlock.has(key)) return '<span class="o">⏳ odemykám…</span>';
        if (o.unlockAt) return `<span class="o" title="Úroveň se právě odemyká">🔓 do ${clock(Date.now() + (o.unlockAt - sn))}</span>`;
        const { c, exact } = unlockCost(i), miss = lacks(r.v, c);
        const tip = `Klikni a úroveň se začne odemykat. ${exact ? 'Cena' : 'Obvyklá cena'}: ${costTxt(c)}.` + (r.v.res ? ` Ve vesnici je ${RES.map(x => fmt(r.v.res[x]) + ' ' + RES_NAME[x]).join(', ')}${miss.length ? ' – ' + (exact ? 'nestačí' : 'asi nestačí') + ' (' + miss.map(x => RES_NAME[x]).join(', ') + ')' : ''}.` : '');
        return `<button type="button" class="btn lk${miss.length ? ' no' : ''}" data-unlock="${key}" title="${esc(tip)}">🔒</button>`;
      }
      if (o.busyUntil > sn) return `<span class="o" title="Výprava je na cestě">⏳ do ${clock(Date.now() + (o.busyUntil - sn))}</span>`;
      const s = r.squads.find(x => x.opt === i);
      if (s) return `<b class="good" title="${esc(unitsTxt(s.units))} · zisk ≈ ${fmt(s.loot)}">${fmt(Object.values(s.units).reduce((a, n) => a + n, 0))} j.</b> <span class="o">${hms(s.dur)}</span>`;
      return '<span class="o">–</span>';
    };
    vlist.innerHTML = `<table><thead><tr><th></th><th>Vesnice</th><th>Typ</th>${[1, 2, 3, 4].map(i => `<th>${esc(world.options[i].name)}</th>`).join('')}<th>Poznámka</th></tr></thead><tbody>${
      plan.rows.map(r => `<tr class="${offSet.has(r.v.id) ? 'off' : r.squads.length ? '' : ''}"><td><input type="checkbox" data-vid="${r.v.id}"${offSet.has(r.v.id) ? '' : ' checked'}></td>
        <td data-l="Vesnice">${esc(r.v.name)}${r.v.x != null ? ` <span class="o">(${r.v.x}|${r.v.y})</span>` : ''}</td>
        <td data-l="Typ">${r.type === 'off' ? '⚔️ off' : r.type === 'def' ? '🛡️ def' : ''}${r.type && r.typeBy === 'units' ? ' <span class="o" title="Vesnice není ve skupině útočných ani obranných – typ je jen odhad podle jednotek, které jsou zrovna doma. Zařaď ji ve hře do skupiny, nebo vyber skupiny v Nastavení.">?</span>' : r.typeBy === 'both' ? ' <span class="o" title="Vesnice je v obou skupinách – beru ji jako útočnou.">(obě)</span>' : ''}</td>
        ${[1, 2, 3, 4].map(i => `<td data-l="${esc(world.options[i].name)}">${cell(r, i)}</td>`).join('')}
        <td class="note"${r.note ? ' data-l="Proč"' : ''}>${esc(r.note)}</td></tr>`).join('')}</tbody></table>`;
    vlist.querySelectorAll('[data-unlock]').forEach(bt => { bt.onclick = () => { const [vid, i] = bt.dataset.unlock.split(':').map(Number); unlock(vid, i); }; });
    vlist.querySelectorAll('[data-vid]').forEach(cb => {
      cb.onchange = () => { const s = new Set(cfg.off.map(Number)); if (cb.checked) s.delete(+cb.dataset.vid); else s.add(+cb.dataset.vid); cfg.off = [...s]; saveCfg(); replan(); };
    });
  }
  function updateButtons() {
    if (!ui) return;
    const b = ui.q('[data-sendall]');
    b.disabled = busy || !plan.squads.length;
    b.textContent = plan.squads.length ? `⏩ Poslat vše (${plan.squads.length})` : '⏩ Poslat vše';
    ui.q('[data-load]').disabled = busy;
  }

  // auto = otevřeno hlídáním po návratu výprav
  function open(auto) {
    if (!ui) build();
    const hidden = ui.w.style.display !== 'flex';
    ui.w.style.display = 'flex';
    if (!world || auto || (hidden && Date.now() - loadedAt > 30000)) reload(); else render();
    stopFlash();
  }

  // ================= HLÍDÁNÍ NÁVRATU =================
  let pill = null, flashTimer = null, origTitle = document.title;
  function beep(n) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      const ac = new AC();
      for (let k = 0; k < n; k++) { const o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = 880; g.gain.value = 0.15; o.connect(g); g.connect(ac.destination); o.start(ac.currentTime + k * 0.35); o.stop(ac.currentTime + k * 0.35 + 0.18); }
      setTimeout(() => { try { ac.close(); } catch (e) { /* nic */ } }, n * 400 + 500);
    } catch (e) { /* zvuk bez kliknutí prohlížeč nemusí povolit */ }
  }
  function startFlash() {
    if (flashTimer) return;
    let on = false;
    flashTimer = setInterval(() => { on = !on; document.title = on ? '🧺 SBĚR JE ZPĚT' : origTitle; }, 1000);
    const stop = () => { stopFlash(); window.removeEventListener('focus', stop); document.removeEventListener('click', stop, true); };
    window.addEventListener('focus', stop); document.addEventListener('click', stop, true);
  }
  function stopFlash() { if (flashTimer) { clearInterval(flashTimer); flashTimer = null; document.title = origTitle; } }
  function ensurePill() {
    if (pill || !document.body) return;
    pill = document.createElement('div');
    pill.id = 'dksb-pill';
    pill.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99998;padding:3px 9px;font:bold 12px Verdana,Arial,sans-serif;background:#fff8e6;color:#000;border:1px solid #7d510f;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.4);cursor:pointer;user-select:none';
    pill.title = 'Hromadný sběr – klikni pro otevření okna';
    pill.onclick = () => open(false);
    document.body.appendChild(pill);
    window.addEventListener('resize', placePill);
  }
  // Tlačítko vlevo dole se vyhne tlačítkům jiných skriptů (Suroviny, Balanc, Malé vesnice, hodiny…):
  // když by některé překrývalo, sedne si nad něj. Celá okna (širší / vyšší) neřeší.
  function placePill() {
    if (!pill || pill.style.display === 'none') return;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const pr = pill.getBoundingClientRect();
    if (!pr.width || !vh) return;
    const left = 8, cands = [], seen = new Set([pill]);
    const consider = (el) => {
      if (!el || el.nodeType !== 1 || seen.has(el)) return;
      seen.add(el);
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') return;
      const r = el.getBoundingClientRect();
      if (r.height < 10 || r.height > 80 || r.width < 10 || r.width > 320) return;
      if (r.left > left + pr.width + 4 || r.right < left - 4) return;         // vodorovně úplně mimo
      cands.push(r);
    };
    for (const el of document.body.children) consider(el);
    if (typeof document.elementsFromPoint === 'function') {
      for (const x of [left + 6, left + Math.round(pr.width / 2)]) for (let y = vh - 4; y > Math.max(0, vh - 420); y -= 8) for (const el of document.elementsFromPoint(x, y) || []) { let n = el; for (let i = 0; i < 4 && n && n !== document.body; i++, n = n.parentElement) consider(n); }
    }
    let b = 8;
    for (let i = 0; i < 12; i++) {
      const top = vh - b - pr.height, bot = vh - b;
      const hit = cands.find(r => r.top < bot + 4 && r.bottom > top - 4);
      if (!hit) break;
      b = Math.round(vh - hit.top + 6);
    }
    if (b > vh - pr.height - 40) b = 8;                                        // nahoře už není místo → zůstane dole
    if (pill.style.bottom !== b + 'px') pill.style.bottom = b + 'px';
  }
  let pillTicks = 0;
  // jednou za vteřinu: odpočet + když se výpravy vrátily, otevřít okno
  function tick() {
    const st = loadJSON(ST_KEY, null);
    const target = watchTarget(st);
    const left = target - Date.now();
    if (cfg.pill !== false) {
      ensurePill();
      if (pill) {
        pill.style.display = '';
        const done = target > 0 && left <= 0;
        const txt = !target ? '🧺 Sběr' : done ? '🧺 Sběr je zpět' : '🧺 ' + hms(left / 1000);
        if (pill.textContent !== txt) pill.textContent = txt;
        pill.style.background = done ? '#c8eab4' : '#fff8e6';
        if (pillTicks < 12 || pillTicks % 5 === 0) placePill();                 // ostatní skripty svá tlačítka přidávají postupně
        pillTicks++;
      }
    } else if (pill) pill.style.display = 'none';
    const wait = WATCH_LAG_MS + (document.visibilityState === 'hidden' ? 4000 : 0);   // skrytá záložka dá přednost té, na kterou se díváš
    if (cfg.watch && target > 0 && left <= -wait && st && !st.notified) {
      st.notified = true; saveJSON(ST_KEY, st);   // ať se okno neotevře v každé záložce / po každém načtení stránky znovu
      if (cfg.sound) beep(3);
      startFlash();
      try { if (cfg.notify && 'Notification' in window && Notification.permission === 'granted') { const nt = new Notification('Divoké kmeny – sběr je zpět', { body: 'Výpravy se vrátily. Klikni sem a pak na Poslat vše.' }); nt.onclick = () => { try { window.focus(); nt.close(); } catch (e) { /* nic */ } }; } } catch (e) { /* nic */ }
      open(true);
    }
  }

  // ================= START =================
  window.__dkSber = { open: () => open(false), _test: { parseMass, splitArgs, planVillage, computePlan, durOf, needCarry, setWorld, normVillage, cfg, getPlan: () => plan, getVillages: () => villages, getGroups: () => groups, typeGroup, groupType, getAll: () => allVils, unlock, verifyUnlocks, changeGroups, pendingUnlock, tick, busyInfo, loadAll, sendAll, reload, state: () => loadJSON(ST_KEY, null) } };
  setInterval(tick, 1000);
  tick();
  if (!FROM_TM) open(false);   // z rychlé volby: rovnou otevřít okno
})();
