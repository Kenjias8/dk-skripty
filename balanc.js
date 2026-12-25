// ==UserScript==
// @name         DK – Balanc surovin
// @namespace    kenji.dk
// @version      1.12
// @description  Vyrovná suroviny mezi vesnicemi na stejná procenta skladu. Skupiny ze hry určují, odkud se posílá, a které vesnice se plní výš. Každé odeslání potvrzuješ kliknutím.
// @match        https://*.divokekmeny.cz/game.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==
//
// Jeden soubor pro obojí (stejný kód na PC i na telefonu):
//  • z rychlé volby (i na telefonu) – okno se rovnou otevře:
//      javascript:$.getScript('https://kenjias8.github.io/dk-skripty/balanc.js');void(0);
//  • v Tampermonkey – přidá tlačítko „⚖️ Balanc“ vlevo dole.

(function () {
  'use strict';

  const FROM_TM = typeof GM_info !== 'undefined';   // spuštěno z Tampermonkey (jinak z rychlé volby)
  const gd = window.game_data;
  if (!gd || !gd.player) { if (!FROM_TM) alert('Spusť to ve hře (Divoké kmeny).'); return; }
  if (window.__dkBalanc && window.__dkBalanc.open) { window.__dkBalanc.open(); return; }

  // ================= NASTAVENÍ =================
  const LS_KEY = 'dkBalanc_' + gd.world;
  const DEFAULTS = {
    off: [],          // vesnice, které se balancu neúčastní (neposílají ani nedostávají), id
    reserve: 0,       // kolik každé suroviny nechat v posílající vesnici
    cap: 1000,        // nosnost jednoho obchodníka
    minSend: 1000,    // menší zásilky neposílat
    tolerance: 3,     // rozdíl menší než tolik % skladu se neřeší
    mixMode: '',      // vyrovnávání surovin mezi sebou ve vesnici: abs = přísně (nic nad úroveň suroviny, které je ve vesnici nejmíň),
                      // avg = podle průměru účtu (chování do verze 1.1), off = každá surovina zvlášť; '' = odvodit ze starého „mix“
    mix: true,        // staré nastavení (do verze 1.1)
    pauseMin: 10,     // „Poslat vše“: náhodná pauza mezi zásilkami od … (s)
    pauseMax: 20,     // … do (s)
    smallLimit: -1,   // malé vesnice = pod tolik bodů; 0 = žádné zvláštní zacházení, -1 = převzít limit ze skriptu „Suroviny do malých vesnic“ (jinak 3000)
    smallRule: 'keep',// co s malými vesnicemi: keep = doplňovat + pryč posílat jen to, co mají nad smallKeep % skladu; recv = jen doplňovat; skip = úplně vynechat
    smallKeep: 70,    // (keep) malá vesnice nikdy neklesne pod tolik % skladu
    smallSendPts: 1000, // (keep) pryč posílá až malá vesnice od tolika bodů; menší se jen doplňují
    prioGroups: [],   // skupiny vesnic (id ze hry), které se plní výš než ostatní – např. OFF po akci
    prioBonus: 30,    // upřednostněné vesnice mají cíl o tolik % skladu výš než ostatní
    prioClay: 15,     // … hlína jen o tolik % skladu výš (na rekrut je jí potřeba nejmíň; co je navíc, z upřednostněné vesnice odejde)
    prioMax: 95,      // … ale nejvýš tolik % skladu
    prioKeep: 50,     // ostatním vesnicím zůstane aspoň tolik % toho, co by měly bez upřednostnění (ať se balancují dál, jen na nižší úroveň)
    vopen: true,      // tabulka vesnic (teď → po balancu) rozbalená
    vsort: 'name',    // řazení tabulky vesnic: name = podle názvu, dev = nejdál od cíle první
  };
  const RES = ['wood', 'stone', 'iron'];
  const RES_NAME = { wood: 'Dřevo', stone: 'Hlína', iron: 'Železo' };
  const RES_COLOR = { wood: '#8b5a2b', stone: '#c46a3a', iron: '#7a7f86' };
  const REQ_DELAY_MS = 250;

  // ================= POMOCNÉ =================
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Math.round(n || 0).toLocaleString('cs-CZ');
  const pct = (a, b) => (b > 0 ? Math.round(a / b * 100) : 0);
  const num = t => { const n = parseInt(String(t || '').replace(/[^\d]/g, ''), 10); return isNaN(n) ? 0 : n; };
  const coordRe = /(\d{1,3})\|(\d{1,3})/;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const BOT_SEL = '#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection';

  function loadCfg() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(LS_KEY) || '{}')); }
    catch (e) { return { ...DEFAULTS }; }
  }
  const VERSION = '1.12';
  const STALE_MS = 5 * 60 * 1000;   // po téhle době se údaje před „Poslat vše“ načtou znovu
  let loadedAt = 0;                 // kdy se naposledy načetly vesnice
  const cfg = loadCfg();
  if (!['abs', 'avg', 'off'].includes(cfg.mixMode)) cfg.mixMode = cfg.mix === false ? 'off' : 'abs';
  const loadJSON = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const saveJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* nic */ } };
  if (!(cfg.smallLimit >= 0)) cfg.smallLimit = Math.max(0, Math.round(+(loadJSON('dkVystavba_' + gd.world, {}) || {}).limit || 3000));
  // malá vesnice = pod limit bodů (když body neznám, za malou se nebere)
  const isSmall = (v) => cfg.smallLimit > 0 && v.points != null && v.points < cfg.smallLimit;
  const smallSkip = (v) => isSmall(v) && cfg.smallRule === 'skip';   // úplně mimo balanc
  // posílá jen to, co má nad smallKeep % skladu (od smallSendPts bodů)
  const smallKeepV = (v) => isSmall(v) && cfg.smallRule !== 'skip' && cfg.smallRule !== 'recv' && v.points >= cfg.smallSendPts;
  // jen příjem: doplňuje se, ale nic z ní neodchází
  const smallRecv = (v) => isSmall(v) && cfg.smallRule !== 'skip' && !smallKeepV(v);
  const saveCfg = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); } catch (e) { /* nic */ } };

  // ================= SKUPINY: ODKUD SE POSÍLÁ =================
  // Zaškrtnuté skupiny ze hry určují, které vesnice smějí POSÍLAT (přijímat můžou dál všechny).
  //   „jen ony posílají“ = posílají jen vesnice zaškrtnutých skupin
  //   „ony neposílají“   = posílají všechny kromě zaškrtnutých (třeba OFF po akci)
  // Nic zaškrtnuto = posílají všechny. Když se vesnice zaškrtnuté skupiny nepodaří zjistit, neposílá se nic.
  const srcGroups = (() => {
    let list = [], note = '', vils = [], loading = 0, lastEl = null, lastCb = null;
    const sets = new Map();   // id skupiny → Set id vesnic | null (nepodařilo se načíst)
    const sel = () => (Array.isArray(cfg.srcGroups) ? cfg.srcGroups : []).map(Number).filter(id => id > 0);
    const mode = () => (cfg.srcGroupsMode === 'except' ? 'except' : 'only');
    const nameOf = (id) => (list.find(g => g.id === id) || {}).name || ('skupina ' + id);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const call = (method, screen, params, data) => new Promise((resolve, reject) => {
      try {
        const TW = window.TribalWars;
        if (method === 'get' && TW && typeof TW.get === 'function') TW.get(screen, params, resolve, (e) => reject(new Error((e && e.message) || 'chyba')));
        else if (method === 'post' && TW && typeof TW.post === 'function') TW.post(screen, params, data, resolve, (e) => reject(new Error((e && e.message) || 'chyba')));
        else reject(new Error('hra tuhle funkci nenabízí'));
      } catch (e) { reject(e); }
      setTimeout(() => reject(new Error('bez odpovědi')), 15000);
    });
    const page = async (params) => {
      const u = new URL('/game.php', location.origin);
      u.searchParams.set('village', gd.village.id);
      const t = new URLSearchParams(location.search).get('t');   // zástup
      if (t) u.searchParams.set('t', t);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      const r = await fetch(u.toString(), { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      if (doc.querySelector('#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection')) throw new Error('ochrana proti botům');
      return doc;
    };
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/^[\s\[>]+|[\s\]<]+$/g, '').trim();
    const selectedIn = (doc) => { const s = doc.querySelector('strong.group-menu-item[data-group-id], strong[data-group-id]'); return s ? +s.getAttribute('data-group-id') || 0 : -1; };   // -1 = stránka to neukazuje

    // seznam skupin: dotazem hry, záložně z odkazů na stránce
    async function loadList() {
      let out = [];
      try {
        const r = await call('get', 'groups', { mode: 'overview', ajax: 'load_group_menu' });
        const res = (r && (r.result || (r.response && r.response.result))) || [];
        out = res.filter(g => g && g.type !== 'separator' && +g.group_id > 0).map(g => ({ id: +g.group_id, name: clean(g.name) }));
      } catch (e) { /* záloha níž */ }
      if (!out.length) {
        const seen = new Set();
        for (const el of document.querySelectorAll('.group-menu-item[data-group-id], a.group-menu-item[href*="group="]')) {
          const id = +(el.getAttribute('data-group-id') || (/[?&]group=(\d+)/.exec(el.getAttribute('href') || '') || [])[1] || 0);
          const name = clean(el.textContent);
          if (!(id > 0) || seen.has(id) || !name) continue;
          seen.add(id); out.push({ id, name });
        }
      }
      list = out;
      note = out.length ? '' : 'skupiny se nepodařilo načíst (jsou jen s prémiovým účtem)';
    }
    // vesnice jedné skupiny; null = nepodařilo se zjistit
    async function loadSet(id, st) {
      const known = new Set(vils.map(v => v.id));
      const byXY = new Map(vils.filter(v => v.x != null).map(v => [v.x + '|' + v.y, v.id]));
      // 1) dotaz hry
      try {
        const r = await call('post', 'groups', { ajax: 'load_villages_from_group' }, { group_id: id });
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
      // 2) záloha: přehled produkce přepnutý na tu skupinu (přepne ve hře vybranou skupinu → pak se vrací zpět).
      //    Výsledek beru, jen když stránka skupinu potvrdí, nebo ukáže míň vesnic než všechny.
      try {
        if (st.orig == null) {   // jakou skupinu má hra vybranou teď (ať ji jde vrátit)
          let o = -1;
          try { o = selectedIn(await page({ screen: 'overview_villages', mode: 'prod', page: -1 })); } catch (e) { /* nic */ }
          if (o < 0) o = selectedIn(document);
          st.orig = o >= 0 ? o : (+gd.group_id || 0);
        }
        st.touched = true;
        const doc = await page({ screen: 'overview_villages', mode: 'prod', group: id, page: -1 });
        const ids = new Set();
        for (const el of doc.querySelectorAll('.quickedit-vn[data-id], #production_table [data-id], #production_table a[href*="village="]')) {
          const vid = +(el.getAttribute('data-id') || (/[?&]village=(\d+)/.exec(el.getAttribute('href') || '') || [])[1] || 0);
          if (vid > 0 && known.has(vid)) ids.add(vid);
        }
        if (selectedIn(doc) === id || (ids.size && ids.size < known.size)) return ids;
      } catch (e) { /* nic */ }
      return null;
    }
    // dotáhne vesnice zaškrtnutých skupin, které ještě nejsou načtené
    async function ensure(onProgress) {
      const want = sel().filter(id => !sets.get(id));
      if (!want.length) return;
      const st = { touched: false, orig: null };
      loading++;
      try {
        for (const id of want) {
          onProgress && onProgress('Načítám vesnice skupiny „' + nameOf(id) + '“…');
          sets.set(id, await loadSet(id, st));
          await wait(250);
        }
      } finally {
        loading--;
        if (st.touched) { try { await page({ screen: 'overview_villages', mode: 'prod', group: st.orig || 0, page: -1 }); } catch (e) { /* nic */ } }
      }
    }
    // volat po načtení vesnic
    async function load(villageList, onProgress) {
      vils = villageList || [];
      sets.clear();
      try { await loadList(); } catch (e) { list = []; note = 'skupiny se nepodařilo načíst'; }
      if (list.length) {   // skupiny, které už ve hře nejsou, zahodit
        const keep = sel().filter(id => list.some(g => g.id === id));
        if (keep.length !== sel().length) { cfg.srcGroups = keep; saveCfg(); }
      }
      try { await ensure(onProgress); } catch (e) { /* stav ukáže řádek skupin */ }
    }
    // smí vesnice posílat?
    function allowed(id) {
      const s = sel();
      if (!s.length) return true;
      if (s.some(g => !sets.get(g))) return false;   // skupina se (ještě) nenačetla → radši neposílat nic
      const inAny = s.some(g => sets.get(g).has(+id));
      return mode() === 'only' ? inAny : !inAny;
    }
    const blocked = (id) => sel().length > 0 && !allowed(id);
    async function changed() {
      if (lastCb) lastCb();
      try { await ensure(); } catch (e) { /* nic */ }
      if (lastCb) lastCb();
    }
    // řádek se zaškrtávátky; onChange = přepočet a překreslení
    function render(el, onChange) {
      lastEl = el; lastCb = onChange;
      if (!el) return;
      if (!vils.length) { el.innerHTML = ''; return; }
      if (!list.length) { el.innerHTML = `<span class="o">Skupiny: ${esc(note || 'žádné nemáš')}</span>`; return; }
      const on = new Set(sel());
      const bad = [...on].filter(id => sets.has(id) && !sets.get(id));
      const n = vils.filter(v => allowed(v.id)).length;
      el.innerHTML = '<b title="Skupiny ze hry: určují, ze kterých vesnic se smí posílat. Přijímat můžou dál všechny vesnice. Víc zaškrtnutých skupin se sečte.">Posílat ze skupin:</b> ' +
        `<label style="white-space:nowrap"><input type="checkbox" data-sgall${on.size ? '' : ' checked'}> všechny vesnice</label> ` +
        list.map(g => {
          const st = sets.get(g.id);
          return `<label style="white-space:nowrap"><input type="checkbox" data-sgid="${g.id}"${on.has(g.id) ? ' checked' : ''}> ${esc(g.name)}` + (on.has(g.id) && st ? ` <span class="o">(${st.size})</span>` : '') + '</label>';
        }).join(' ') +
        ' <label style="white-space:nowrap" title="Co znamená zaškrtnutá skupina: buď posílají jen její vesnice, nebo naopak její vesnice neposílají (třeba OFF, kde chceš suroviny nechat na rekrut).">zaškrtnuté: <select data-sgmode><option value="only">jen ony posílají</option><option value="except">ony neposílají</option></select></label>' +
        (!on.size ? '' : loading ? ' <span class="o">načítám vesnice skupiny…</span>'
          : bad.length ? ` <b style="color:#8b0000">⛔ Vesnice skupiny ${bad.map(id => '„' + esc(nameOf(id)) + '“').join(', ')} se nepodařilo načíst – dokud to tak je, neposílá se nic. Zkus načíst znovu, nebo ji odškrtni.</b>`
          : [...on].some(id => !sets.has(id)) ? ' <span class="o">načítám vesnice skupiny…</span>'
          : ` <span class="o">→ posílat smí ${n} z ${vils.length} vesnic</span>`);
      const gm = el.querySelector('[data-sgmode]');
      gm.value = mode();
      gm.onchange = () => { cfg.srcGroupsMode = gm.value === 'except' ? 'except' : 'only'; saveCfg(); if (lastCb) lastCb(); };
      const all = el.querySelector('[data-sgall]');
      all.onchange = () => { if (!sel().length) { all.checked = true; return; } cfg.srcGroups = []; saveCfg(); changed(); };
      el.querySelectorAll('[data-sgid]').forEach(cb => {
        cb.onchange = () => { const s = new Set(sel()); if (cb.checked) s.add(+cb.dataset.sgid); else s.delete(+cb.dataset.sgid); cfg.srcGroups = [...s]; saveCfg(); changed(); };
      });
    }
    return { load, allowed, blocked, render, get active() { return sel().length > 0; }, _sets: sets };
  })();


  function gameMsg(text, isError) {
    try { if (window.UI) { isError ? window.UI.ErrorMessage(text, 4000) : window.UI.SuccessMessage(text, 2500); return; } } catch (e) { /* nic */ }
    console.log('[DK Balanc] ' + text);
  }

  function gameUrl(params, villageId) {
    const u = new URL('/game.php', location.origin);
    u.searchParams.set('village', villageId || gd.village.id);
    const t = new URLSearchParams(location.search).get('t');   // zástup
    if (t) u.searchParams.set('t', t);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  async function fetchHtml(params, villageId) {
    const r = await fetch(gameUrl(params, villageId), { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = await r.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (doc.querySelector(BOT_SEL)) throw new Error('Hra ukázala ochranu proti botům – vyřeš ji ve hře a načti znovu.');
    return { html, doc };
  }

  // ================= NAČTENÍ VESNIC =================
  // číslo suroviny: přímo v prvku (.res.wood), nebo hned ZA ikonkou (.icon.header.wood) – tak to je v aplikaci
  function resValue(row, r) {
    for (const el of row.querySelectorAll('.' + r)) {
      if (/\d/.test(el.textContent)) return num(el.textContent);
      let t = '', n = el.nextSibling;
      while (n) {
        if (n.nodeType === 1 && (n.matches('.wood, .stone, .iron') || n.querySelector('.wood, .stone, .iron'))) break;
        t += n.textContent;
        n = n.nextSibling;
      }
      const m = t.match(/\d+(?:\.\d{3})*/);
      if (m) return num(m[0]);
    }
    return null;
  }

  // data hry (game_data) z HTML libovolné stránky – suroviny a sklad vesnice, vždy spolehlivé
  function parseGameData(html) {
    for (const key of ['updateGameData(', 'game_data = ', 'game_data=']) {
      const i = html.indexOf(key);
      if (i < 0) continue;
      const start = html.indexOf('{', i);
      if (start < 0) continue;
      let depth = 0, inStr = false, bs = false;
      for (let j = start; j < html.length; j++) {
        const ch = html[j];
        if (inStr) { if (bs) bs = false; else if (ch === '\\') bs = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
          try { const g = JSON.parse(html.slice(start, j + 1)); if (g && g.village) return g; } catch (e) { /* nic */ }
          break;
        }
      }
    }
    return null;
  }

  // Přehledy → Produkce (prémiový účet): všechny vesnice jedním načtením
  function parseProduction(doc) {
    const table = doc.querySelector('#production_table') || [...doc.querySelectorAll('table')].find(t => t.querySelector('.wood'));
    if (!table) return null;
    const head = [...(table.querySelector('tr') || { cells: [] }).cells];
    const storIdx = head.findIndex(th => /sklad|storage|kapacita/i.test(th.textContent) || th.querySelector('img[src*="storage"], .storage'));
    const merIdx = head.findIndex(th => /obchodn|merchant|trader/i.test(th.textContent + ' ' + (th.getAttribute('title') || '')) || th.querySelector('img[src*="market"], img[src*="merchant"], img[src*="trader"], [title*="bchodn"]'));
    const ptsIdx = head.findIndex(th => /^\s*(body|points)\s*$/i.test(th.textContent));
    const farmIdx = head.findIndex(th => /selsk|farm|statek/i.test(th.textContent + ' ' + (th.getAttribute('title') || '')) || th.querySelector('img[src*="farm"], [title*="elsk"]'));
    const out = [];
    for (const row of table.querySelectorAll('tr')) {
      if (row.querySelector('th')) continue;
      const link = row.querySelector('a[href*="village="]');
      const label = row.querySelector('.quickedit-label') || link;
      const text = label ? label.textContent : (row.cells[0] ? row.cells[0].textContent : '');
      const cm = coordRe.exec(text);
      if (!cm) continue;
      let id = 0;
      const dataId = row.querySelector('[data-id]');
      if (dataId) id = num(dataId.getAttribute('data-id'));
      if (!id && link) { const m = /village=(\d+)/.exec(link.getAttribute('href')); if (m) id = +m[1]; }
      if (!id) continue;
      const res = {};
      for (const r of RES) res[r] = resValue(row, r);
      if (RES.some(r => res[r] == null)) {
        for (const c of row.cells) {
          const nums = (c.textContent.match(/\d+(?:\.\d{3})*/g) || []).map(num);
          if (nums.length === 3 && !c.textContent.includes('/')) { [res.wood, res.stone, res.iron] = nums; break; }
        }
      }
      let merchants = null, merchantsAll = null;
      for (const c of row.cells) {
        const mm = /^(\d+)\/(\d+)$/.exec(c.textContent.replace(/\s+/g, ''));
        if (mm && c.querySelector('a[href*="market"]')) { merchants = +mm[1]; merchantsAll = +mm[2]; }
      }
      if (merchants == null && merIdx >= 0 && row.cells[merIdx]) {
        // sloupec „Obchodníci“ podle záhlaví; prázdná buňka = vesnice nemá tržiště
        const t = row.cells[merIdx].textContent.replace(/[\s.]/g, '');
        const mm = /^(\d+)\/(\d+)$/.exec(t);
        if (mm) { merchants = +mm[1]; merchantsAll = +mm[2]; }
        else if (!/\d/.test(t)) { merchants = 0; merchantsAll = 0; }
      } else if (merchants == null) {
        [...row.cells].some((c, ci) => {
          if (ci === farmIdx) return false;
          const mm = /^(\d+)\/(\d+)$/.exec(c.textContent.replace(/[\s.]/g, ''));
          if (mm && +mm[2] <= 300) { merchants = +mm[1]; merchantsAll = +mm[2]; return true; }
          return false;
        });
      }
      const storage = storIdx >= 0 && row.cells[storIdx] ? num(row.cells[storIdx].textContent) || null : null;
      const points = ptsIdx >= 0 && row.cells[ptsIdx] ? num(row.cells[ptsIdx].textContent) || null : null;
      out.push({ id, name: text.replace(/\s*\(\d{1,3}\|\d{1,3}\).*$/, '').trim(), x: +cm[1], y: +cm[2], ...res, merchants, merchantsAll, storage, points });
    }
    return out.length ? out : null;
  }

  // pojistka: tržiště každé vesnice (suroviny a sklad z dat hry, obchodníci z tržiště)
  async function loadViaMarket(list, onProgress) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      onProgress && onProgress(`Načítám vesnici ${i + 1}/${list.length}…`);
      try {
        const { html, doc } = await fetchHtml({ screen: 'market', mode: 'send' }, v.id);
        const g = parseGameData(html);
        const gv = (g && g.village) || {};
        const mer = doc.querySelector('#market_merchant_available_count');
        const merAll = doc.querySelector('#market_merchant_total_count');
        out.push({ ...v,
          wood: gv.wood != null ? Math.floor(gv.wood) : (v.wood || 0),
          stone: gv.stone != null ? Math.floor(gv.stone) : (v.stone || 0),
          iron: gv.iron != null ? Math.floor(gv.iron) : (v.iron || 0),
          storage: gv.storage_max ? Math.floor(gv.storage_max) : (v.storage || null),
          points: gv.points != null ? +gv.points : (v.points ?? null),
          merchants: mer ? num(mer.textContent) : (v.merchants ?? 0),
          merchantsAll: merAll ? num(merAll.textContent) : (v.merchantsAll ?? null) });
      } catch (e) {
        if (/botům/.test(e.message)) throw e;
        out.push({ ...v, err: e.message });
      }
      await sleep(REQ_DELAY_MS);
    }
    return out;
  }

  async function loadMyVillageList() {
    const r = await fetch('/map/village.txt', { credentials: 'include' });
    const txt = await r.text();
    const out = [];
    for (const line of txt.split('\n')) {
      const p = line.split(',');
      if (p.length < 5 || +p[4] !== +gd.player.id) continue;
      let name = p[1];
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { /* nic */ }
      out.push({ id: +p[0], name, x: +p[2], y: +p[3], points: +p[5] || 0 });
    }
    return out;
  }

  let villages = [];

  // ================= SUROVINY NA CESTĚ =================
  // Co už k vesnici jede, počítá se, jako by tam už bylo – jinak by druhé spuštění poslalo totéž znovu
  // a po doručení by se suroviny zase vozily zpátky.
  const WAY_KEY = 'dkBalanc_way_' + gd.world;               // zásilky odeslané tímto skriptem (záloha, když nejde přečíst přehled transportů)
  const WAY_OTHER_KEYS = ['dkVystavba_way_' + gd.world];    // zásilky ze skriptu „Suroviny do malých vesnic“
  const SPEED_KEYS = ['dkBalanc_speed_' + gd.world, 'dkVystavba_speed_' + gd.world];
  const MERCHANT_MIN_PER_FIELD = 6;                         // obchodník: 6 minut na pole při rychlosti světa 1
  let inc = { source: 'none', rows: 0 };                    // odkud jsou údaje o cestě: overview = přehled transportů, own = jen vlastní zásilky
  let worldSpeed = null;
  for (const k of SPEED_KEYS) { const v = Number(loadJSON(k, 0)); if (v > 0 && !worldSpeed) worldSpeed = v; }

  async function loadWorldSpeed() {
    if (worldSpeed) return;
    try {
      const r = await fetch('/interface.php?func=get_config', { credentials: 'include' });
      const xml = new DOMParser().parseFromString(await r.text(), 'text/xml');
      const sp = parseFloat((xml.querySelector('config > speed') || xml.querySelector('speed') || {}).textContent);
      if (sp > 0) { worldSpeed = sp; saveJSON(SPEED_KEYS[0], sp); }
    } catch (e) { /* nic – počítá se s rychlostí 1 */ }
  }

  // Přehledy → Transporty → Příchozí: každý řádek = jedna zásilka; cíl se pozná podle souřadnic
  function parseIncoming(doc) {
    const table = doc.querySelector('#trades_table');
    if (!table) return null;
    const byCoord = new Map(villages.map(v => [v.x + '|' + v.y, v]));
    const rows = [...table.querySelectorAll('tr')];
    const head = rows.find(tr => tr.querySelector('th'));
    // sloupec „Cíl“ (s ohledem na sloučené buňky záhlaví)
    let toIdx = -1;
    if (head) {
      let col = 0;
      for (const th of head.cells) {
        if (toIdx < 0 && (/^\s*(c[ií]l|kam)(\s|:|$)/i.test(th.textContent) || /destination|target/i.test(th.textContent))) toIdx = col;
        col += th.colSpan || 1;
      }
    }
    const coordsOf = el => [...(el ? el.textContent : '').matchAll(/(\d{1,3})\|(\d{1,3})/g)].map(m => +m[1] + '|' + +m[2]);
    const out = new Map();
    let dataRows = 0, ok = 0;
    for (const row of rows) {
      if (row.querySelector('th')) continue;
      const all = coordsOf(row);
      if (!all.length) continue;
      dataRows++;
      const res = {};
      let sum = 0;
      for (const r of RES) { res[r] = resValue(row, r) || 0; sum += res[r]; }
      if (!sum) continue;
      // cíl: souřadnice ve sloupci „Cíl“; bez poznatelného záhlaví poslední souřadnice v řádku (ve hře je pořadí odkud → kam).
      // Když cíl není moje vesnice, řádek se nepočítá.
      let dest = all[all.length - 1];
      if (toIdx >= 0 && row.cells[toIdx]) { const c = coordsOf(row.cells[toIdx]); if (c.length) dest = c[c.length - 1]; }
      const v = byCoord.get(dest);
      if (!v) continue;
      ok++;
      const cur = out.get(v) || { wood: 0, stone: 0, iron: 0 };
      for (const r of RES) cur[r] += res[r];
      out.set(v, cur);
    }
    return { map: out, dataRows, ok };
  }

  async function loadIncoming(onProgress) {
    for (const v of villages) v.inc = { wood: 0, stone: 0, iron: 0 };
    inc = { source: 'none', rows: 0 };
    onProgress && onProgress('Načítám suroviny na cestě…');
    let parsed = null;
    try { const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'trader', type: 'inc', group: 0, page: -1 }); parsed = parseIncoming(doc); }
    catch (e) { if (/botům/.test(e.message)) throw e; }
    if (parsed && (parsed.dataRows === 0 || parsed.ok > 0)) {
      inc = { source: 'overview', rows: parsed.ok };
      for (const [v, res] of parsed.map) for (const r of RES) v.inc[r] = res[r];
      return;
    }
    // záloha: zásilky, které poslaly moje skripty a podle odhadu ještě nedorazily
    const now = Date.now();
    const mine = loadJSON(WAY_KEY, []).filter(w => w && w.arr > now);
    saveJSON(WAY_KEY, mine);
    let list = mine;
    for (const k of WAY_OTHER_KEYS) list = list.concat(loadJSON(k, []).filter(w => w && w.arr > now));
    const byId = new Map(villages.map(v => [v.id, v]));
    let cnt = 0;
    for (const w of list) {
      const v = byId.get(+w.to);
      if (!v) continue;
      cnt++;
      for (const r of RES) v.inc[r] += Number(w[r]) || 0;
    }
    inc = { source: 'own', rows: cnt };
  }

  // zapsat odeslanou zásilku (pro zálohu výše); příjezd = vzdálenost × 6 min ÷ rychlost světa
  function trackWay(sh) {
    const arr = Date.now() + sh.d * MERCHANT_MIN_PER_FIELD / (worldSpeed || 1) * 60000;
    const way = loadJSON(WAY_KEY, []).filter(w => w && w.arr > Date.now());
    way.push({ to: sh.to.id, wood: sh.send.wood, stone: sh.send.stone, iron: sh.send.iron, arr });
    saveJSON(WAY_KEY, way);
  }

  async function loadVillages(onProgress) {
    onProgress && onProgress('Načítám přehled produkce…');
    let list = null;
    try { const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'prod', page: -1 }); lastProdDoc = doc; list = parseProduction(doc); }
    catch (e) { if (/botům/.test(e.message)) throw e; }
    // kontrola proti datům hry u aktuální vesnice – jiný formát přehledu (aplikace) se tím pozná
    const cur = list && list.find(v => v.id === +gd.village.id);
    const gv = gd.village || {};
    const broken = !list || list.every(v => !v.wood && !v.stone && !v.iron) || list.some(v => !v.storage || v.merchants == null) ||
      (cur && RES.some(r => gv[r] > 1000 && Math.abs((cur[r] || 0) - gv[r]) > Math.max(2000, gv[r] * 0.2)));
    if (broken) list = await loadViaMarket(list || await loadMyVillageList(), onProgress);
    villages = list.filter(v => !v.err);
    // body vesnic (kvůli vynechání malých): z přehledu / dat hry, jinak z mapy světa (tam se obnovují asi po hodině)
    if (cfg.smallLimit > 0 && villages.some(v => v.points == null)) {
      try { const wp = new Map((await loadMyVillageList()).map(v => [v.id, v.points])); for (const v of villages) if (v.points == null && wp.has(v.id)) v.points = wp.get(v.id); }
      catch (e) { /* bez bodů se malé vesnice nevynechají */ }
    }
    loadedAt = Date.now();
    try { await loadPrioGroups(onProgress); } catch (e) { groupsNote = 'Skupiny se nepodařilo načíst.'; }
    await loadIncoming(onProgress);
    loadWorldSpeed();   // jen pro odhad příjezdu vlastních zásilek, nečeká se na něj
    return villages;
  }

  // ================= VÝPOČET BALANCU =================
  // ================= SKUPINY VESNIC (upřednostnění) =================
  // Zaškrtnuté skupiny (ze hry, prémiový účet) se plní výš než ostatní vesnice – např. off vesnice po akci, ať se rozjede rekrut.
  let groups = [];                 // [{ id, name }] skupiny hráče
  const groupVils = new Map();     // id skupiny -> Set(id vesnic); chybí = ještě nenačteno, null = nepodařilo se načíst
  let groupsNote = '';             // když skupiny nejdou načíst
  let lastProdDoc = null;          // naposledy načtený přehled produkce (záloha pro seznam skupin)
  let groupTouched = false;        // záložní načtení přepnulo ve hře vybranou skupinu → po načtení ji vrátit

  const twCall = (method, screen, params, data) => new Promise((resolve, reject) => {
    try {
      const TW = window.TribalWars;
      if (method === 'get' && TW && typeof TW.get === 'function') TW.get(screen, params, resolve, (e) => reject(new Error((e && e.message) || 'chyba')));
      else if (method === 'post' && TW && typeof TW.post === 'function') TW.post(screen, params, data, resolve, (e) => reject(new Error((e && e.message) || 'chyba')));
      else reject(new Error('hra tuhle funkci nenabízí'));
    } catch (e) { reject(e); }
    setTimeout(() => reject(new Error('bez odpovědi')), 15000);
  });
  const cleanGroupName = (s) => String(s || '').replace(/\s+/g, ' ').replace(/^[\s\[>]+|[\s\]<]+$/g, '').trim();

  // seznam skupin: napřed dotazem hry, záložně z odkazů v přehledu produkce
  async function loadGroups() {
    let list = [];
    try {
      const r = await twCall('get', 'groups', { mode: 'overview', ajax: 'load_group_menu' });
      const res = (r && (r.result || (r.response && r.response.result))) || [];
      list = res.filter(g => g && g.type !== 'separator' && +g.group_id > 0).map(g => ({ id: +g.group_id, name: cleanGroupName(g.name) }));
    } catch (e) { /* zkusí se záloha */ }
    if (!list.length && lastProdDoc) {
      const seen = new Set();
      for (const el of lastProdDoc.querySelectorAll('[data-group-id], a[href*="group="]')) {
        const id = +(el.getAttribute('data-group-id') || (/[?&]group=(\d+)/.exec(el.getAttribute('href') || '') || [])[1] || 0);
        const name = cleanGroupName(el.textContent);
        if (!(id > 0) || seen.has(id) || !name) continue;
        seen.add(id); list.push({ id, name });
      }
    }
    groups = list;
    groupsNote = list.length ? '' : 'Skupiny se nepodařilo načíst (jsou jen s prémiovým účtem).';
    return list;
  }

  // vesnice jedné skupiny: napřed dotazem hry, záložně přehledem produkce pro tu skupinu
  async function loadGroupVillages(id) {
    const ids = new Set();
    const byXY = new Map(villages.map(v => [v.x + '|' + v.y, v.id]));
    try {
      const r = await twCall('post', 'groups', { ajax: 'load_villages_from_group' }, { group_id: id });
      const html = (r && (r.html || (r.response && r.response.html))) || '';
      const doc = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
      for (const a of doc.querySelectorAll('a[href*="village="], [data-village-id]')) {
        const vid = +(a.getAttribute('data-village-id') || (/[?&]village=(\d+)/.exec(a.getAttribute('href') || '') || [])[1] || 0);
        if (vid > 0) ids.add(vid);
      }
      for (const m of doc.body.textContent.matchAll(/(\d{1,3})\|(\d{1,3})/g)) { const vid = byXY.get(+m[1] + '|' + +m[2]); if (vid) ids.add(vid); }
      if (html) { groupVils.set(id, ids); return ids; }
    } catch (e) { /* zkusí se záloha */ }
    try {
      const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'prod', group: id, page: -1 });
      groupTouched = true;
      for (const v of parseProduction(doc) || []) ids.add(v.id);
      groupVils.set(id, ids);
      return ids;
    } catch (e) { groupVils.set(id, null); return null; }
  }

  // načte skupiny a vesnice těch zaškrtnutých; po záložním načtení vrátí ve hře původně vybranou skupinu
  async function loadPrioGroups(onProgress) {
    groupVils.clear();
    onProgress && onProgress('Načítám skupiny vesnic…');
    await loadGroups();
    const want = (cfg.prioGroups || []).map(Number).filter(id => groups.some(g => g.id === id));
    for (const id of want) { onProgress && onProgress('Načítám vesnice skupiny…'); await loadGroupVillages(id); await sleep(REQ_DELAY_MS); }
    await restoreGroup();
  }
  async function restoreGroup() {
    if (!groupTouched) return;
    groupTouched = false;
    let sel = 0;
    try { const s = lastProdDoc && lastProdDoc.querySelector('strong[data-group-id], strong.group-menu-item'); if (s) sel = +(s.getAttribute('data-group-id') || 0) || 0; } catch (e) { /* 0 = všechny */ }
    try { await fetchHtml({ screen: 'overview_villages', mode: 'prod', group: sel, page: -1 }); } catch (e) { /* nic */ }
  }
  // id vesnic ve všech zaškrtnutých (a načtených) skupinách
  function prioSet() {
    const out = new Set();
    for (const id of (cfg.prioGroups || []).map(Number)) { const s = groupVils.get(id); if (s) for (const v of s) out.add(v); }
    return out;
  }

  // Všude se počítá se stavem „ve vesnici + na cestě do ní“.
  // Pro každou surovinu: cílové zaplnění f = součet surovin / součet skladů (zúčastněných vesnic).
  // Cíl vesnice = f × její sklad. Nad cílem = přebytek, pod cílem = nedostatek.
  // Zásilky: dvojice (přebytek → nedostatek) od nejbližších; omezené obchodníky a nikdy nad cíl příjemce (= nikdy nad sklad).
  function computePlan() {
    const off = new Set(cfg.off.map(Number));
    const vs = villages.filter(v => !off.has(v.id) && !smallSkip(v) && v.storage > 0);
    const plan = { vs, f: {}, fp: {}, ships: [], after: new Map(), prio: new Set(), tf: (v, r) => (plan.prio.has(v.id) ? plan.fp[r] : plan.f[r]) || 0 };
    if (vs.length < 2) return plan;

    const sumS = vs.reduce((a, v) => a + v.storage, 0);
    const sur = new Map(), def = new Map();
    const have = (v, r) => (v[r] || 0) + ((v.inc && v.inc[r]) || 0);   // ve vesnici + na cestě do ní
    // UPŘEDNOSTNĚNÉ SKUPINY: jejich vesnice mají cíl o „prioBonus“ % skladu výš než ostatní (nejvýš „prioMax“ %).
    // Součet surovin se nemění – o co víc jde do upřednostněných, o to míň zbude na ostatní.
    const pset = prioSet();
    for (const v of vs) if (pset.has(v.id)) plan.prio.add(v.id);
    const sumP = vs.reduce((a, v) => a + (plan.prio.has(v.id) ? v.storage : 0), 0), sumO = sumS - sumP;
    const canP = sumP > 0 && sumO > 0;
    // rozdíl zvlášť pro hlínu: na rekrut je jí potřeba nejmíň, takže se jí do upřednostněných vozí míň a přebytek z nich odchází
    const BR = { wood: canP ? Math.max(0, cfg.prioBonus) / 100 : 0, stone: canP ? Math.max(0, Math.min(cfg.prioClay, cfg.prioBonus)) / 100 : 0, iron: canP ? Math.max(0, cfg.prioBonus) / 100 : 0 };
    const M = Math.min(1, Math.max(0.1, cfg.prioMax / 100));
    if (!(BR.wood > 0)) plan.prio.clear();
    for (const r of RES) {
      const T = vs.reduce((a, v) => a + have(v, r), 0);
      const uni = Math.min(1, T / sumS);
      const B = plan.prio.size ? BR[r] : 0;
      if (!B) { plan.f[r] = plan.fp[r] = uni; continue; }
      // ostatním vždy zůstane aspoň „prioKeep“ % toho, co by měly bez upřednostnění – když surovin není dost, rozdíl se zmenší
      const minO = uni * Math.max(0, Math.min(100, cfg.prioKeep)) / 100;
      let fo = (T - sumP * B) / sumS, fpv;
      if (fo < minO) { fo = minO; fpv = (T - sumO * fo) / sumP; }                              // nestačí na celý rozdíl → ostatním jejich minimum, zbytek upřednostněným
      else fpv = fo + B;
      if (fpv > M) { fpv = M; fo = Math.min(1, (T - sumP * M) / sumO); }                       // strop upřednostněných → zbytek ostatním
      if (fo >= fpv) fo = fpv = uni;                                                           // surovin je tolik, že by ostatní byly výš → všem stejně
      plan.f[r] = Math.max(0, fo); plan.fp[r] = fpv;
    }
    for (const v of vs) {
      const s = {}, d = {};
      const tol = v.storage * cfg.tolerance / 100;
      for (const r of RES) {
        const target = plan.tf(v, r) * v.storage;
        const diff = have(v, r) - target;
        // Poslat jde jen to, co ve vesnici opravdu leží – a jen to, co leží NAD cílem.
        // Co sem teprve jede, se dál neposílá (dřív se kvůli zásilce na cestě odvezla i zásoba, která ve vesnici ležela).
        // Z malé vesnice (pod limit bodů) se neposílá nic – jen se doplňuje.
        // Malá vesnice od určitých bodů posílá jen to, co má nad smallKeep % skladu (pod tu hranici nikdy neklesne).
        const floor = smallKeepV(v) ? v.storage * cfg.smallKeep / 100 : 0;
        // Vesnice mimo skupiny, ze kterých se posílá, nic neodesílá – jen přijímá.
        s[r] = diff > tol && !smallRecv(v) && srcGroups.allowed(v.id) ? Math.max(0, (v[r] || 0) - Math.max(target, cfg.reserve, floor)) : 0;
        d[r] = -diff > tol ? -diff : 0;
      }
      sur.set(v, s); def.set(v, d);
    }
    const Z = () => ({ wood: 0, stone: 0, iron: 0 });
    const ships = new Map();   // "odkud>kam" -> zásilka (víc dávek mezi stejnými vesnicemi se sloučí)
    // volní obchodníci se počítají po zásilkách (každá zásilka se zaokrouhluje na celé obchodníky)
    const merLeft = new Map(vs.map(v => [v, v.merchants || 0]));
    const capFor = (a, b) => {
      const sh = ships.get(a.id + '>' + b.id);
      const old = sh ? sh.total : 0;
      return merLeft.get(a) * cfg.cap + (Math.ceil(old / cfg.cap) * cfg.cap - old);   // volní obchodníci + volné místo u posledního obchodníka této zásilky
    };
    const recv = new Map(vs.map(v => [v, Z()])), out = new Map(vs.map(v => [v, Z()]));
    const addShip = (a, b, d, send) => {
      const key = a.id + '>' + b.id;
      let sh = ships.get(key);
      if (!sh) { sh = { v: a, to: b, d, send: Z(), total: 0, merchants: 0, key }; ships.set(key, sh); }
      let sum = 0;
      for (const r of RES) {
        sh.send[r] += send[r]; sum += send[r];
        sur.get(a)[r] -= send[r]; def.get(b)[r] -= send[r];
        recv.get(b)[r] += send[r]; out.get(a)[r] += send[r];
      }
      const before = Math.ceil(sh.total / cfg.cap);
      sh.total += sum;
      merLeft.set(a, merLeft.get(a) - (Math.ceil(sh.total / cfg.cap) - before));
      return sum;
    };
    const pairs = [];
    for (const a of vs) {
      if (!RES.some(r => sur.get(a)[r] > 0) || !merLeft.get(a)) continue;
      for (const b of vs) if (a !== b && RES.some(r => sur.get(a)[r] > 0 && def.get(b)[r] > 0)) pairs.push({ a, b, d: dist(a, b) });
    }
    // zásilky do upřednostněných vesnic mají přednost (když obchodníci nestačí na všechno), jinak od nejbližších
    pairs.sort((x, y) => ((plan.prio.has(y.b.id) ? 1 : 0) - (plan.prio.has(x.b.id) ? 1 : 0)) || x.d - y.d);

    if (cfg.mixMode === 'off') {
      // každá surovina zvlášť (upřednostněné vesnice od nejprázdnější)
      if (plan.prio.size) {
        const fill = (v) => Math.min(...RES.map(r => have(v, r) / v.storage));
        pairs.sort((x, y) => ((plan.prio.has(y.b.id) ? 1 : 0) - (plan.prio.has(x.b.id) ? 1 : 0)) || (plan.prio.has(x.b.id) ? fill(x.b) - fill(y.b) : 0) || x.d - y.d);
      }
      for (const { a, b, d } of pairs) {
        const sa = sur.get(a), db = def.get(b);
        const cap = capFor(a, b);
        if (cap < cfg.minSend) continue;
        const want = {};
        let total = 0;
        for (const r of RES) { want[r] = Math.max(0, Math.min(sa[r], db[r])); total += want[r]; }
        if (total <= 0) continue;
        const k = total > cap ? cap / total : 1;   // málo obchodníků -> poměrně zkrátit
        const send = Z();
        let sum = 0;
        for (const r of RES) { send[r] = Math.floor(want[r] * k / 100) * 100; sum += send[r]; }
        if (sum < cfg.minSend) continue;
        addShip(a, b, d, send);
      }
    } else {
      // VYROVNÁVÁNÍ I MEZI SUROVINAMI
      // Žádná surovina se do vesnice nepošle víc než o krok nad tu, které má vesnice nejméně
      // → nedostatková surovina (třeba železo) má přednost; když ji není odkud vzít, nejde tam ani dřevo.
      // Úroveň suroviny:
      //   abs (přísně) = % skladu vesnice. Vesnice s 21k dřeva a 2k železa žádné dřevo nedostane, dokud nedostane železo.
      //   avg          = % cíle suroviny (cíl = průměr účtu). Když je na účtu obecně málo železa, bere se 2k železa
      //                  jako „skoro dost“ a dřevo se posílá dál (chování do verze 1.1).
      // Suroviny se přidávají po krocích (víc kol), aby se vesnice zvedala rovnoměrně, i když je vozí různé vesnice.
      const ABS = cfg.mixMode === 'abs';
      const STEP = ABS ? 0.01 : 0.05;   // krok: 1 % skladu / 5 % cíle
      const tgt = (v, r) => plan.tf(v, r) * v.storage;
      // Při upřednostnění mají vesnice cíle surovin různě vysoko (u upřednostněných je hlína níž). Aby nižší cíl jedné suroviny
      // nebrzdil ostatní, měří se úroveň suroviny v poměru k jejímu cíli: suroviny rostou společně, každá ke svému cíli.
      // Při upřednostnění se cíle surovin liší i u ostatních vesnic (hlíny jim zbude víc), proto se tak měří všechny.
      // Bez upřednostnění se nic nemění (úroveň = % skladu).
      const wOf = (v, r) => { if (!plan.prio.size) return 1; const t = plan.prio.has(v.id) ? plan.fp : plan.f; const mx = Math.max(t.wood || 0, t.stone || 0, t.iron || 0); return mx > 0 ? (t[r] || 0) / mx : 1; };
      const den = (v, r) => (ABS ? v.storage * wOf(v, r) : tgt(v, r));
      const frac = (v, r) => (den(v, r) > 0 ? (have(v, r) + recv.get(v)[r] - out.get(v)[r]) / den(v, r) : Infinity);
      // dávka z a do b: všechny suroviny, které a může dát, zvednout na společnou úroveň T
      const bundle = (a, b, cap, capLevel) => {
        const sa = sur.get(a), db = def.get(b);
        const cur = {}, ceil = {}, give = [];
        let limit = 1;   // nad cíl nikdy
        if (capLevel != null) limit = Math.min(limit, capLevel);   // upřednostněné se plní postupně od nejprázdnější (strop pro tohle kolo)
        for (const r of RES) {
          if (!(den(b, r) > 0)) continue;
          cur[r] = frac(b, r);
          const room = Math.max(0, Math.min(sa[r], db[r]));
          ceil[r] = cur[r] + room / den(b, r);
          if (room >= 100) give.push(r);
          // surovina, kterou tahle dávka nevozí, drží strop ostatních (abs: vždy; avg: jen když jí vesnice má pod cílem).
          // abs: přebytek, který vesnice sama ještě odešle, se bere jako už odeslaný.
          else if (ABS) limit = Math.min(limit, cur[r] - sur.get(b)[r] / den(b, r) + STEP);
          else if (cur[r] < 1) limit = Math.min(limit, cur[r] + STEP);
        }
        if (!give.length) return null;
        // surovina, které má odesílatel málo (zastaví se pod ostatními), taky drží strop
        const levelAt = (T) => {
          const top = Math.min(T, limit);
          let lim2 = top;
          for (const r of give) if (ceil[r] < top) lim2 = Math.min(lim2, ceil[r] + STEP);
          return lim2;
        };
        const amountAt = (T) => { const L = levelAt(T); return give.reduce((s, r) => s + Math.max(0, (Math.min(L, ceil[r]) - cur[r]) * den(b, r)), 0); };
        let lo = Math.min(...give.map(r => cur[r])), hi = Math.max(limit, lo);
        if (amountAt(hi) > cap) { for (let it = 0; it < 50; it++) { const mid = (lo + hi) / 2; if (amountAt(mid) > cap) hi = mid; else lo = mid; } }
        else lo = hi;
        const L = levelAt(lo);
        const send = Z();
        for (const r of give) send[r] = Math.floor(Math.max(0, (Math.min(L, ceil[r]) - cur[r]) * den(b, r)) / 100 + 1e-9) * 100;
        return send;
      };
      // 1. FÁZE – UPŘEDNOSTNĚNÉ VESNICE OD NEJPRÁZDNĚJŠÍ: v každém kole se zvedají jen ty nejprázdnější (o kousek nad tu úplně
      // nejprázdnější), takže se suroviny rozdělí mezi všechny upřednostněné rovnoměrně a rekrut se rozjede všude –
      // ne že obchodníci naplní nejbližší vesnici celou a na vzdálenější nezbude. Ostatní vesnice přijdou na řadu potom.
      if (plan.prio.size) {
        const PSTEP = ABS ? 0.02 : 0.05;
        const pairsP = pairs.filter(p => plan.prio.has(p.b.id));
        const lvlOf = (v) => { let m = Infinity; for (const r of RES) if (den(v, r) > 0 && def.get(v)[r] >= 100) m = Math.min(m, frac(v, r)); return m; };
        const stuck = new Set();
        for (let round = 0; round < 3000; round++) {
          const open = vs.filter(v => plan.prio.has(v.id) && !stuck.has(v) && lvlOf(v) < Infinity);
          if (!open.length) break;
          const lv = new Map(open.map(v => [v, lvlOf(v)]));
          const capP = Math.min(...lv.values()) + PSTEP;
          const got = new Map();
          let moved = 0;
          // napřed nejprázdnější vesnice, k ní od nejbližších
          const order = pairsP.filter(p => lv.has(p.b) && lv.get(p.b) < capP).sort((x, y) => (lv.get(x.b) - lv.get(y.b)) || x.d - y.d);
          for (const { a, b, d } of order) {
            const cap = capFor(a, b);
            if (cap < 100) continue;
            const send = bundle(a, b, cap, capP);
            if (!send) continue;
            const sum = send.wood + send.stone + send.iron;
            if (sum < 100) continue;
            const m = addShip(a, b, d, send);
            moved += m; got.set(b, (got.get(b) || 0) + m);
          }
          // vesnice pod stropem, která v tomhle kole nic nedostala, už nedostane (není odkud / drží ji pravidlo mezi surovinami)
          let newStuck = 0;
          for (const [v, l] of lv) if (l < capP && !(got.get(v) >= 100)) { stuck.add(v); newStuck++; }
          if (moved < 100 && !newStuck) break;
        }
      }
      // (2. fáze) kola: v každém dostane každá vesnice krok od nejbližších, dokud je co posílat
      for (let round = 0; round < 80; round++) {
        let moved = 0;
        for (const { a, b, d } of pairs) {
          const cap = capFor(a, b);
          if (cap < 100) continue;
          const send = bundle(a, b, cap);
          if (!send) continue;
          const sum = send.wood + send.stone + send.iron;
          if (sum < 100) continue;
          moved += addShip(a, b, d, send);
        }
        if (moved < 100) break;
      }
      // malé zásilky pod minimum zrušit (víc je jich dohromady málo – nevyplatí se obchodníci)
      const dropSmall = () => {
        let any = false;
        for (const [key, sh] of ships) {
          const tot = sh.send.wood + sh.send.stone + sh.send.iron;
          if (tot >= cfg.minSend) continue;
          for (const r of RES) { sur.get(sh.v)[r] += sh.send[r]; def.get(sh.to)[r] += sh.send[r]; recv.get(sh.to)[r] -= sh.send[r]; out.get(sh.v)[r] -= sh.send[r]; }
          merLeft.set(sh.v, merLeft.get(sh.v) + Math.ceil(tot / cfg.cap));
          ships.delete(key);
          any = true;
        }
        return any;
      };
      dropSmall();
      if (ABS) {
        // Pojistka pravidla „přísně“: po zrušení malých zásilek (nebo když vesnice sama něco odesílá) nesmí žádná dovezená
        // surovina skončit víc než o krok nad tou, které má vesnice nejméně. Co je navíc, ubere se ze zásilek (od nejvzdálenějších).
        for (let it = 0; it < 50; it++) {
          let changed = false;
          for (const b of vs) {
            const fin = {}, lv = {};
            for (const r of RES) { fin[r] = have(b, r) + recv.get(b)[r] - out.get(b)[r]; lv[r] = den(b, r) > 0 ? fin[r] / den(b, r) : Infinity; }
            const top = Math.min(lv.wood, lv.stone, lv.iron) + STEP;   // úroveň (u běžné vesnice % skladu, u upřednostněné v poměru k cíli)
            for (const r of RES) {
              if (recv.get(b)[r] <= 0 || !(den(b, r) > 0)) continue;
              let excess = Math.ceil((lv[r] - top) * den(b, r) / 100 - 1e-9) * 100;
              if (excess < 100) continue;
              const inbound = [...ships.values()].filter(sh => sh.to === b && sh.send[r] > 0).sort((x, y) => y.d - x.d);
              for (const sh of inbound) {
                if (excess < 100) break;
                const cut = Math.min(sh.send[r], excess);
                sh.send[r] -= cut; sh.total -= cut; excess -= cut;
                recv.get(b)[r] -= cut; out.get(sh.v)[r] -= cut; sur.get(sh.v)[r] += cut; def.get(b)[r] += cut;
                changed = true;
              }
            }
          }
          if (dropSmall()) changed = true;
          if (!changed) break;
        }
      }
    }
    for (const sh of ships.values()) { sh.total = sh.send.wood + sh.send.stone + sh.send.iron; sh.merchants = Math.ceil(sh.total / cfg.cap); }
    // pro přehled vesnic: volní obchodníci po naplánování, kolik každá vesnice odešle a kolik přebytku zůstalo (u vesnic s obchodníky / bez nich)
    plan.merLeft = merLeft; plan.sent = out;
    plan.surFree = Z(); plan.surStuck = Z();
    for (const v of vs) for (const r of RES) { const x = Math.max(0, sur.get(v)[r]); if (merLeft.get(v) > 0) plan.surFree[r] += x; else plan.surStuck[r] += x; }
    plan.ships = [...ships.values()].filter(sh => sh.total > 0).sort((x, y) => x.d - y.d);

    // stav po balancu a po doručení všeho, co je na cestě (pro přehled vesnic)
    for (const v of vs) plan.after.set(v, { wood: have(v, 'wood'), stone: have(v, 'stone'), iron: have(v, 'iron') });
    for (const s of plan.ships) {
      if (sent.get(s.key) === 'ok') continue;
      const fa = plan.after.get(s.v), fb = plan.after.get(s.to);
      for (const r of RES) { fa[r] -= s.send[r]; fb[r] += s.send[r]; }
    }
    return plan;
  }

  // ================= ODESLÁNÍ =================
  const sent = new Map();   // key "odkud>kam" -> 'ok' | 'err:…'
  let plan = { vs: [], f: {}, fp: {}, ships: [], after: new Map(), prio: new Set(), tf: () => 0 };

  function sendShip(s) {
    return new Promise((resolve) => {
      if (!window.TribalWars || typeof window.TribalWars.post !== 'function') {
        resolve({ ok: false, msg: 'Hra nenabízí odeslání (TribalWars.post) – načti stránku hry znovu.' });
        return;
      }
      try {
        window.TribalWars.post('market', { ajaxaction: 'map_send', village: s.v.id },
          { target_id: s.to.id, wood: s.send.wood, stone: s.send.stone, iron: s.send.iron },
          (resp) => resolve({ ok: true, msg: (resp && resp.message) || 'Odesláno' }),
          (err) => resolve({ ok: false, msg: (err && (err.message || err.error)) || 'Odeslání se nepovedlo' }));
      } catch (e) { resolve({ ok: false, msg: e.message }); }
    });
  }

  // Zásilka neprošla (typicky ve vesnici mezitím ubyli obchodníci nebo suroviny – stavba, rekrutace, jiný skript,
  // správce účtu). Načte se skutečný stav té vesnice z jejího tržiště a všechny její ještě neodeslané zásilky se podle něj
  // zmenší. Zmenšená zásilka se zkusí ještě jednou; když neprojde ani pak, zůstane ❌ s důvodem od hry.
  async function fitSourceAfterFail(failed, msg) {
    if (failed.retried) return;
    failed.retried = true;
    const v = failed.v;
    setStatus(`${v.name}: zásilka neprošla (${msg}) – ověřuji skutečný stav vesnice…`);
    let fresh = null;
    try { fresh = (await loadViaMarket([v]))[0]; } catch (e) { return; }
    if (!fresh || fresh.err) return;
    const believed = v.merchants;   // s kolika volnými obchodníky skript počítal
    for (const k of ['wood', 'stone', 'iron', 'merchants', 'merchantsAll', 'storage']) if (fresh[k] != null) v[k] = fresh[k];
    let mer = v.merchants || 0;
    const av = {};
    for (const r of RES) av[r] = Math.max(0, Math.floor(((v[r] || 0) - cfg.reserve) / 100) * 100);
    for (const sh of plan.ships) {
      if (sh.v !== v) continue;
      const st = sent.get(sh.key);
      if (st && sh !== failed) continue;              // odeslané a dřívější chyby nechat
      const send = {}, why = [];
      let total = 0;
      for (const r of RES) {
        send[r] = Math.min(sh.send[r], av[r]);
        if (send[r] < sh.send[r]) why.push(`${RES_NAME[r].toLowerCase()} ve vesnici jen ${fmt(v[r] || 0)}`);
        total += send[r];
      }
      if (total > mer * cfg.cap) {
        why.unshift(`volných obchodníků jen ${mer}` + (believed != null && believed !== v.merchants ? ` (skript počítal s ${believed})` : ''));
        const k = mer * cfg.cap / total;
        total = 0;
        for (const r of RES) { send[r] = Math.floor(send[r] * k / 100 + 1e-9) * 100; total += send[r]; }
      }
      if (total === sh.total) {
        // podle čerstvých údajů je všeho dost – zásilku, která neprošla, zkusit ještě jednou beze změny
        if (sh === failed) { sh.note = 'neprošla, zkouší se znovu'; sent.delete(sh.key); }
      } else if (total < Math.max(100, cfg.minSend)) {
        sent.set(sh.key, 'err:' + (why.join(', ') || msg));
        total = 0;
      } else {
        sh.send = send; sh.total = total; sh.merchants = Math.ceil(total / cfg.cap);
        sh.note = 'zmenšeno – ' + why.join(', ');
        sent.delete(sh.key);
      }
      if (total > 0) { mer -= Math.ceil(total / cfg.cap); for (const r of RES) av[r] -= (sent.has(sh.key) ? 0 : sh.send[r]); }
    }
  }

  // ================= UI =================
  let ui = null, busy = false, sendingAll = false;


  function injectStyles() {
    const st = document.createElement('style');
    st.textContent = `
      #dkb{position:fixed;inset:4vh 3vw;z-index:100001;background:#f4e4bc;border:2px solid #7d510f;border-radius:8px;display:none;flex-direction:column;
        font:13px Verdana,Arial,sans-serif;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #dkb select{max-width:100%}
      #dkb .opts label{max-width:100%}
      #dkb .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#c1a264;border-bottom:1px solid #7d510f;border-radius:6px 6px 0 0}
      #dkb .hd b{flex:1;font-size:15px}
      #dkb .bd{flex:1;overflow:auto;padding:8px 10px}
      #dkb .row2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
      #dkb input[type=number]{font-size:14px;padding:3px}
      #dkb .btn{font-size:13px;padding:5px 10px}
      #dkb .big{font-size:16px !important;padding:10px 18px !important;font-weight:bold}
      #dkb .opts{background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:6px 8px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:6px 14px}
      #dkb .sum{background:#fff8e6;border:1px solid #c1a264;border-radius:4px;padding:6px 8px;margin-bottom:8px}
      #dkb .o{color:#6b5a3a;font-size:11px}
      #dkb .warn{color:#8b0000}
      #dkb .why{color:#8b0000;font-size:11px;white-space:normal}
      #dkb b.good{color:#1d6b1d}
      #dkb b.bad{color:#b35a00}
      #dkb td.note{white-space:normal;font-size:11px;color:#6b3a00;min-width:150px;max-width:340px}
      #dkb details{margin-bottom:8px}
      #dkb summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dkb table{width:100%;border-collapse:collapse}
      #dkb th{background:#c1a264;padding:4px;text-align:left;white-space:nowrap}
      #dkb td{padding:4px;border-bottom:1px solid #e3d3a6;white-space:nowrap}
      #dkb td.n{text-align:right}
      #dkb tr.off td{opacity:.45}
      #dkb tr.ok td{background:#d8f0c8}
      #dkb tr.err td{background:#f6d0c8}
      #dkb tr.next td{outline:2px solid #2e7d32;outline-offset:-2px}
      #dkb .bar{display:inline-block;width:56px;height:8px;background:#e3d3a6;border-radius:2px;vertical-align:middle;overflow:hidden;margin-right:3px}
      #dkb .bar i{display:block;height:100%}
      #dkb .ic{display:inline-block;width:12px;height:12px;vertical-align:middle;margin:0 2px 0 4px;border-radius:2px}
      #dkb .ft{padding:8px 10px;border-top:1px solid #7d510f;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#ead6a6;border-radius:0 0 6px 6px}
      #dkb .ft .st{flex:1;min-width:160px}
      #dkb .optbox{margin-bottom:8px;background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:2px 8px}
      #dkb .optbox > summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dkb .optbox .opts{border:none;background:none;padding:4px 0;margin:0}
      @media (max-width:700px){
        #dkb{inset:0;border-radius:0;font-size:12px}
        /* tlačítka hned pod nadpisem – dole je překrývá lišta aplikace (Menu / Hra / Mapa / Účet) */
        #dkb .hd{order:-2;padding:6px 8px}
        #dkb .ft{order:-1;border-top:none;border-bottom:1px solid #7d510f;border-radius:0;padding:6px 8px;gap:6px}
        #dkb .ft .st{flex-basis:100%;order:3;font-size:11px;min-width:0}
        #dkb .big{flex:1 1 0;width:auto;font-size:14px !important;padding:8px 6px !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #dkb .bd{padding:6px 8px 120px}
        #dkb .btn{font-size:12px;padding:4px 8px}
        #dkb table,#dkb thead,#dkb tbody,#dkb tr{display:block;width:auto}
        #dkb thead{display:none}
        #dkb tr{border:1px solid #e3d3a6;border-radius:6px;margin-bottom:4px;padding:3px 6px;background:#fff8e6}
        /* buňky vedle sebe -> karta má 2–3 řádky místo 6 */
        #dkb td{display:inline-block;border:none;padding:1px 8px 1px 0;white-space:nowrap;vertical-align:middle}
        #dkb td.n{text-align:left}
        #dkb td.note{display:block;max-width:none;min-width:0}
        #dkb td.note:empty{display:none}
        #dkb td[data-l]::before{content:attr(data-l) ': ';color:#6b5a3a;font-size:10px}
        #dkb td:last-child .btn{padding:3px 10px}
        #dkb .sum{padding:4px 6px;font-size:12px}
        #dkb .sum .o{display:none}
      }`;
    document.head.appendChild(st);
  }

  function build() {
    injectStyles();
    const w = document.createElement('div');
    w.id = 'dkb';
    w.innerHTML = `
      <div class="hd"><b>⚖️ Balanc surovin <span style="font-weight:normal;font-size:11px;opacity:.7">${VERSION}</span></b><button type="button" class="btn" data-close>✖</button></div>
      <div class="bd">
        <details class="optbox"><summary>⚙️ Nastavení</summary>
          <div class="opts">
          <label>Nechat ve vesnici aspoň <input type="number" data-reserve min="0" step="1000" style="width:80px"> každé</label>
          <label>Neřešit rozdíl pod <input type="number" data-tol min="0" max="50" step="1" style="width:50px"> % skladu</label>
          <label title="Přísně: když má vesnice třeba 21k dřeva a 2k železa, žádné dřevo nedostane, dokud nedostane železo. Podle průměru účtu: když je železa málo na celém účtu, dřevo se posílá dál.">Suroviny mezi sebou <select data-mixmode>
            <option value="abs">přísně – nic nad úroveň suroviny, které je ve vesnici nejmíň</option>
            <option value="avg">podle průměru účtu (jako do verze 1.1)</option>
            <option value="off">nevyrovnávat – každá surovina zvlášť</option></select></label>
          <label>Min. zásilka <input type="number" data-min min="0" step="500" style="width:70px"></label>
          <label title="Malá vesnice = pod tolik bodů. „Posílat jen nad … % skladu“: balanc ji doplňuje a pryč z ní bere jen to, co má nad zadané % skladu (pod tu hranici nikdy neklesne). „Jen doplňovat“: nic z ní nebere. „Úplně vynechat“: nebere z ní ani jí neposílá. 0 bodů = malé vesnice se neřeší, berou se jako ostatní.">Malé vesnice pod <input type="number" data-small min="0" step="500" style="width:70px"> bodů
            <select data-smallmode><option value="keep">doplňovat, posílat jen nad … % skladu</option><option value="recv">jen doplňovat (nic z nich neposílat)</option><option value="skip">úplně vynechat</option></select></label>
          <label title="Platí pro volbu „posílat jen nad … % skladu“: malá vesnice pošle pryč jen to, co má nad tolik % skladu. Pod tuhle hranici nikdy neklesne.">nechat jim <input type="number" data-smallkeep min="0" max="100" step="5" style="width:55px"> % skladu</label>
          <label title="Platí pro volbu „posílat jen nad … % skladu“: pryč posílají až malé vesnice od tolika bodů. Menší se jen doplňují.">posílat až od <input type="number" data-smallpts min="0" step="500" style="width:70px"> bodů</label>
          <label>Nosnost obchodníka <input type="number" data-cap min="100" step="100" style="width:70px"></label>
          <label>Pauza u „Poslat vše“ <input type="number" data-pmin min="0" style="width:50px"> – <input type="number" data-pmax min="0" style="width:50px"> s</label>
        </div>
        </details>
        <div class="row2">
          <button type="button" class="btn" data-load>🔄 Načíst vesnice</button>
        </div>
<div data-sgrow style="display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;margin-bottom:8px"></div>
        <div class="row2" data-grow></div>
        <div class="sum" data-sum>Klikni na „Načíst vesnice“.</div>
        <details data-vbox${cfg.vopen !== false ? ' open' : ''}><summary data-vsum>Vesnice v balancu (zaškrtni, které se účastní)</summary>
          <div class="row2" style="margin-top:4px"><button type="button" class="btn" data-all>✔ všechny</button><button type="button" class="btn" data-none>✖ žádná</button>
            <label>Řadit <select data-vsort><option value="name">podle názvu</option><option value="dev">nejdál od cíle první</option></select></label></div>
          <div data-vlist></div></details>
        <div data-slist></div>
      </div>
      <div class="ft">
        <span class="st" data-st></span>
        <button type="button" class="btn big" data-next>▶ Poslat další</button>
        <button type="button" class="btn big" data-sendall>⏩ Poslat vše</button>
      </div>`;
    document.body.appendChild(w);
    ui = { w, q: s => w.querySelector(s) };

    ui.q('[data-close]').onclick = () => { w.style.display = 'none'; };
    ui.q('[data-load]').onclick = () => reload();
    ui.q('[data-next]').onclick = () => sendNext();
    ui.q('[data-sendall]').onclick = () => sendAll();
    ui.q('[data-all]').onclick = () => { cfg.off = []; saveCfg(); replan(); };
    ui.q('[data-none]').onclick = () => { cfg.off = villages.map(v => v.id); saveCfg(); replan(); };
    const bindNum = (sel, key, min) => {
      const el = ui.q(sel);
      el.value = cfg[key];
      el.onchange = () => { cfg[key] = Math.max(min, Math.round(Number(el.value) || 0)); el.value = cfg[key]; saveCfg(); replan(); };
    };
    bindNum('[data-reserve]', 'reserve', 0);
    bindNum('[data-tol]', 'tolerance', 0);
    bindNum('[data-min]', 'minSend', 0);
    bindNum('[data-small]', 'smallLimit', 0);
    const smSel = ui.q('[data-smallmode]');
    smSel.value = ['skip', 'recv'].includes(cfg.smallRule) ? cfg.smallRule : 'keep';
    smSel.onchange = () => { cfg.smallRule = smSel.value; saveCfg(); replan(); };
    bindNum('[data-smallkeep]', 'smallKeep', 0);
    bindNum('[data-smallpts]', 'smallSendPts', 0);
    bindNum('[data-cap]', 'cap', 100);
    bindNum('[data-pmin]', 'pauseMin', 0);
    bindNum('[data-pmax]', 'pauseMax', 0);
    const vbox = ui.q('[data-vbox]');
    vbox.addEventListener('toggle', () => { if (cfg.vopen !== vbox.open) { cfg.vopen = vbox.open; saveCfg(); } });
    const vsortSel = ui.q('[data-vsort]');
    vsortSel.value = cfg.vsort === 'dev' ? 'dev' : 'name';
    vsortSel.onchange = () => { cfg.vsort = vsortSel.value; saveCfg(); render(); };
    const mixSel = ui.q('[data-mixmode]');
    mixSel.value = cfg.mixMode;
    mixSel.onchange = () => { cfg.mixMode = mixSel.value; cfg.mix = cfg.mixMode !== 'off'; saveCfg(); replan(); };
    w.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); sendNext(); }
    });
  }

  const setStatus = t => { if (ui) ui.q('[data-st]').textContent = t; };

  async function reload() {
    if (busy || sendingAll) return;
    busy = true;
    ui.q('[data-load]').disabled = true;
    try {
      await loadVillages(setStatus);
      await srcGroups.load(villages, setStatus);
      sent.clear();
      setStatus(`Načteno ${villages.length} vesnic.`);
      replan();
    } catch (e) {
      setStatus('⚠️ ' + e.message);
    } finally {
      busy = false;
      ui.q('[data-load]').disabled = false;
      render();
    }
  }

  // řádek „⭐ Upřednostnit skupiny“: zaškrtávátko pro každou skupinu ze hry + o kolik % skladu výš se plní
  function renderGroups() {
    if (!ui) return;
    const el = ui.q('[data-grow]');
    if (!villages.length) { el.innerHTML = ''; return; }
    if (!groups.length) { el.innerHTML = `<span class="o">⭐ Upřednostnění skupin: ${esc(groupsNote || 'žádné skupiny')}</span>`; return; }
    const on = new Set((cfg.prioGroups || []).map(Number));
    const mine = new Set(villages.map(v => v.id));
    el.innerHTML = `<b title="Vesnice ze zaškrtnutých skupin se plní výš než ostatní – např. off vesnice po akci, ať se rozjede rekrut. Suroviny na to jdou z ostatních vesnic.">⭐ Upřednostnit skupiny:</b> ` +
      groups.map(g => {
        const s = groupVils.get(g.id);
        const cnt = s ? [...s].filter(id => mine.has(id)).length : null;
        return `<label style="white-space:nowrap"><input type="checkbox" data-gid="${g.id}"${on.has(g.id) ? ' checked' : ''}> ${esc(g.name)}` +
          (on.has(g.id) ? (s === null ? ' <span class="warn">(vesnice se nepodařilo načíst)</span>' : cnt != null ? ` <span class="o">(${cnt})</span>` : '') : '') + '</label>';
      }).join(' ') +
      ` <label title="O kolik % skladu výš se plní upřednostněné vesnice než ostatní.">o <input type="number" data-pbonus min="0" max="100" step="5" style="width:50px" value="${cfg.prioBonus}"> % skladu víc</label>` +
      ` <label title="Hlíny je na rekrut potřeba nejmíň, proto se jí do upřednostněných vesnic vozí míň. Co má upřednostněná vesnice hlíny navíc, odešle jinam. Když sem dáš stejné číslo jako u ostatních surovin, bere se hlína stejně jako dřevo a železo.">(hlína jen o <input type="number" data-pclay min="0" max="100" step="5" style="width:50px" value="${Math.min(cfg.prioClay, cfg.prioBonus)}"> %)</label>` +
      ` <label title="Upřednostněné vesnice se neplní nad tolik % skladu.">nejvýš do <input type="number" data-pmax min="10" max="100" step="5" style="width:50px" value="${cfg.prioMax}"> %</label>` +
      ` <label title="Ostatní vesnice se balancují dál, jen na nižší úroveň. Tohle číslo říká, kolik jim z jejich běžného podílu vždy zůstane: 50 = aspoň polovina toho, co by měly bez upřednostnění. Když je surovin málo, rozdíl pro upřednostněné se kvůli tomu zmenší. 0 = bez záruky (upřednostněné si můžou vzít všechno).">· ostatním nechat aspoň <input type="number" data-pkeep min="0" max="100" step="10" style="width:50px" value="${cfg.prioKeep}"> % jejich podílu</label>`;
    el.querySelectorAll('[data-gid]').forEach(cb => {
      cb.onchange = async () => {
        const id = +cb.dataset.gid;
        const s = new Set((cfg.prioGroups || []).map(Number));
        if (cb.checked) s.add(id); else s.delete(id);
        cfg.prioGroups = [...s]; saveCfg();
        if (cb.checked && !groupVils.get(id) && !busy && !sendingAll) {
          busy = true; setStatus('Načítám vesnice skupiny…'); updateButtons();
          try { await loadGroupVillages(id); await restoreGroup(); setStatus(''); } catch (e) { setStatus('⚠️ ' + e.message); }
          busy = false;
        }
        replan();
      };
    });
    const num = (sel, key, lo, hi) => { const i = el.querySelector(sel); i.onchange = () => { cfg[key] = Math.max(lo, Math.min(hi, Math.round(Number(i.value) || 0))); saveCfg(); replan(); }; };
    num('[data-pbonus]', 'prioBonus', 0, 100);
    num('[data-pmax]', 'prioMax', 10, 100);
    num('[data-pclay]', 'prioClay', 0, 100);
    num('[data-pkeep]', 'prioKeep', 0, 100);
  }

  // přepočet plánu (po změně nastavení / výběru vesnic). Odeslané zásilky už jsou odečtené/přičtené v datech vesnic,
  // takže nový plán počítá jen se zbytkem.
  function replan() {
    sent.clear();
    plan = computePlan();
    render();
  }

  // Jak vesnice dopadne po balancu: u každé suroviny 0 = v cíli, +1 = zůstane nad cílem, -1 = pod cílem; a proč.
  function villageInfo(v, off) {
    const small = smallSkip(v), recvOnly = smallRecv(v), keep = smallKeepV(v);
    const inn = !off.has(v.id) && !small;
    const af = plan.after.get(v);
    const out = { inn, small, recvOnly, keep, st: { wood: 0, stone: 0, iron: 0 }, bad: [], dev: -1, note: small ? `malá vesnice (${fmt(v.points)} bodů) – balanc ji vynechává` : '' };
    if (!inn || !af || plan.vs.length < 2 || !(v.storage > 0)) return out;
    const tol = cfg.tolerance / 100 + 0.005;   // + půl procenta na zaokrouhlení
    const lvl = (r) => af[r] / v.storage;
    out.dev = 0;
    for (const r of RES) {
      const d = lvl(r) - plan.tf(v, r);
      out.dev = Math.max(out.dev, Math.abs(d));
      if (d > tol) out.st[r] = 1; else if (-d > tol) out.st[r] = -1;
      if (out.st[r]) out.bad.push(r);
    }
    if (!out.bad.length) return out;
    const low = (r) => RES_NAME[r].toLowerCase();
    const notes = [];
    const over = RES.filter(r => out.st[r] > 0), under = RES.filter(r => out.st[r] < 0);
    if (over.length) {
      const names = over.map(low).join(', ');
      const left = plan.merLeft ? plan.merLeft.get(v) || 0 : 0;
      const sentR = (r) => (plan.sent && plan.sent.get(v) ? plan.sent.get(v)[r] : 0);
      // to, co ve vesnici teď leží, po odeslání neklesne pod cíl → navíc je jen to, co sem teprve jede
      const wayOnly = over.filter(r => v.inc && v.inc[r] > 0 && ((v[r] || 0) - sentR(r)) / v.storage <= plan.tf(v, r) + tol);
      if (srcGroups.blocked(v.id)) notes.push(`▲ ${names}: není ve skupinách, ze kterých se posílá – jen přijímá`);
      else if (recvOnly) notes.push(`▲ ${names}: malá vesnice (${fmt(v.points)} bodů) – jen se doplňuje, pryč se z ní neposílá`);
      else if (keep && over.every(r => ((v[r] || 0) - sentR(r)) / v.storage <= cfg.smallKeep / 100 + 0.025)) notes.push(`▲ ${names}: malá vesnice (${fmt(v.points)} bodů) – posílá jen to, co má nad ${cfg.smallKeep} % skladu`);
      else if (wayOnly.length === over.length) notes.push(`▲ ${names}: to navíc sem teprve jede – co je na cestě, se dál neposílá`);
      else if (!v.merchantsAll && !v.merchants) notes.push(`▲ ${names}: vesnice nemá obchodníky, nic poslat nemůže`);
      else if (left <= 0) notes.push(`▲ ${names}: došli obchodníci (${v.merchants ? `všech ${v.merchants} volných` + (v.merchantsAll ? ' z ' + v.merchantsAll : '') + ' už je v plánu' : 'žádný volný' + (v.merchantsAll ? ' z ' + v.merchantsAll : '')})`);
      else if (cfg.reserve > 0 && over.every(r => (v[r] || 0) - sentR(r) <= cfg.reserve + 999)) notes.push(`▲ ${names}: víc nejde kvůli rezervě ${fmt(cfg.reserve)}`);
      else notes.push(`▲ ${names}: přebytek nemá kdo vzít (ostatní jsou plné, drží je pravidlo mezi surovinami, nebo by zásilka byla pod minimum)`);
    }
    if (under.length) {
      const abs = cfg.mixMode === 'abs';
      const lowest = RES.slice().sort((a, b) => lvl(a) - lvl(b))[0];
      // přísné pravidlo drží surovinu nejvýš 1 % skladu nad tou, které je ve vesnici nejmíň
      const held = abs ? under.filter(r => r !== lowest && lvl(r) >= lvl(lowest) + 0.006) : [];
      const free = under.filter(r => !held.includes(r));
      for (const r of free) {
        const stuck = plan.surStuck ? plan.surStuck[r] : 0, avail = plan.surFree ? plan.surFree[r] : 0;
        if ((avail < Math.max(100, cfg.minSend) && stuck >= 1000) || stuck > avail * 2) notes.push(`▼ ${low(r)}: vesnicím, které ${r === 'stone' ? 'ji' : 'ho'} mají navíc, došli obchodníci`);
        else if (avail < Math.max(100, cfg.minSend)) notes.push(`▼ ${low(r)}: nikdo ${r === 'stone' ? 'ji' : 'ho'} nemá navíc (ostatní jsou v toleranci)`);
        else notes.push(`▼ ${low(r)}: zbylé přebytky jinde jsou malé (zásilka by byla pod minimum)`);
      }
      if (held.length) notes.push(`▼ ${held.map(low).join(', ')}: víc nedostane, dokud nedostane ${{ wood: 'dřevo', stone: 'hlínu', iron: 'železo' }[lowest]} (přísné pravidlo mezi surovinami)`);
    }
    out.note = notes.join(' · ');
    return out;
  }

  const bar = (p, r) => `<span class="bar"><i style="width:${Math.min(100, p)}%;background:${RES_COLOR[r]}"></i></span>`;

  function render() {
    if (!ui) return;
    renderGroups();
    srcGroups.render(ui.q('[data-sgrow]'), replan);
    const sumEl = ui.q('[data-sum]');
    const vlist = ui.q('[data-vlist]');
    const slist = ui.q('[data-slist]');
    if (!villages.length) { sumEl.textContent = 'Klikni na „Načíst vesnice“.'; vlist.innerHTML = ''; slist.innerHTML = ''; ui.q('[data-vsum]').textContent = 'Vesnice v balancu (zaškrtni, které se účastní)'; updateButtons(); return; }

    const off = new Set(cfg.off.map(Number));
    const todo = plan.ships.filter(s => !sent.has(s.key));
    const tot = { wood: 0, stone: 0, iron: 0 };
    for (const s of todo) for (const r of RES) tot[r] += s.send[r];
    sumEl.innerHTML = plan.vs.length < 2
      ? '<b>Vyber aspoň 2 vesnice.</b>'
      : (plan.prio.size
        ? `⭐ Cíl upřednostněných (${plan.prio.size} ${plan.prio.size < 5 ? 'vesnice' : 'vesnic'}): ${RES.map(r => `${RES_NAME[r]} <b>${pct(plan.fp[r], 1)} %</b>`).join(' · ')} skladu<br>` +
          `Cíl ostatních: ${RES.map(r => `${RES_NAME[r]} <b>${pct(plan.f[r], 1)} %</b>`).join(' · ')} skladu<br>`
        : `Cíl pro každou vesnici: ${RES.map(r => `${RES_NAME[r]} <b>${pct(plan.f[r], 1)} %</b>`).join(' · ')} skladu<br>`) +
        (todo.length
          ? `Zbývá <b>${todo.length}</b> zásilek: ${RES.map(r => `${RES_NAME[r]} ${fmt(tot[r])}`).join(' · ')}`
          : (plan.ships.length ? '✅ Všechno odesláno.' : '✅ Vesnice jsou vyrovnané – není co posílat (nebo chybí volní obchodníci).')) +
        (cfg.mixMode === 'abs' ? `<div class="o">⚖️ Přísně mezi surovinami: do vesnice nejde surovina, které tam je víc než té, které má nejmíň (v % skladu, rezerva 1 %). Když železo není odkud vzít, nejde tam ani dřevo a hlína.</div>`
          : cfg.mixMode === 'avg' ? `<div class="o">⚖️ Mezi surovinami podle průměru účtu: každá surovina se dorovnává na své průměrné % skladu, nedostatková má přednost.</div>` : '') +
        wayHtml() +
        (villages.some(isSmall) ? `<div>🏠 <b>${villages.filter(isSmall).length}</b> malých vesnic (pod ${fmt(cfg.smallLimit)} bodů) ` +
          (cfg.smallRule === 'skip' ? 'je mimo balanc – nebere se z nich ani se jim neposílá.'
            : cfg.smallRule === 'recv' ? 'se jen doplňuje – balanc do nich posílá, ale nic z nich nebere.'
              : `se doplňuje; pryč posílají jen to, co mají nad ${cfg.smallKeep} % skladu` + (cfg.smallSendPts > 0 ? `, a jen ty od ${fmt(cfg.smallSendPts)} bodů` : '') + '.') + '</div>' : '') +
        (todo.length && Date.now() - loadedAt > STALE_MS ? `<div class="warn">⏱ Údaje jsou ${Math.round((Date.now() - loadedAt) / 60000)} min staré. „Poslat vše“ si je napřed načte znovu; při posílání po jedné klikni na „Načíst vesnice“.</div>` : '') +
        (failedCount() ? `<div class="warn">❌ Nepovedlo se ${failedCount()} zásilek – důvod je u každé v seznamu.</div>` : '') +
        `<div class="o">Nikdy se nepošle víc, než se vejde do skladu příjemce. Když zásilka neprojde, skript si ověří skutečný stav vesnice a pošle, co opravdu jde.</div>`;

    // vesnice: zaplnění teď → po balancu, jestli skončí v cíli, a když ne, tak proč
    const info = new Map(villages.map(v => [v, villageInfo(v, off)]));
    const inPlan = villages.filter(v => info.get(v).inn && plan.after.get(v));
    const offTarget = inPlan.filter(v => info.get(v).bad.length).length;
    const order = villages.slice().sort((a, b) => {
      if (cfg.vsort === 'dev') { const d = info.get(b).dev - info.get(a).dev; if (Math.abs(d) > 1e-9) return d; }
      return a.name.localeCompare(b.name, 'cs');
    });
    ui.q('[data-vsum]').innerHTML = inPlan.length < 2 ? 'Vesnice v balancu (zaškrtni, které se účastní)'
      : `📊 Vesnice: kolik % skladu teď → kolik po balancu · <span style="color:#1d6b1d">${inPlan.length - offTarget} v cíli</span>` +
        (offTarget ? ` · <span style="color:#b35a00">${offTarget} mimo cíl</span>` : '');
    vlist.innerHTML = `<div class="o" style="margin-bottom:4px"><b style="color:#1d6b1d">Zeleně</b> = po balancu a po dojetí všeho, co je na cestě, bude vesnice v cíli (±${cfg.tolerance} % skladu). ` +
      `<b style="color:#b35a00">Oranžově</b> ▲ = zůstane nad cílem, ▼ = pod cílem – proč, je v poznámce.</div>` +
      `<table><thead><tr><th></th><th>Vesnice</th><th>Sklad</th>${RES.map(r => `<th>${RES_NAME[r]} teď → potom` +
        (plan.vs.length >= 2 ? ` <span style="font-weight:normal">(cíl ${plan.prio.size ? '⭐ ' + pct(plan.fp[r], 1) + ' % / ' : ''}${pct(plan.f[r], 1)} %)</span>` : '') + '</th>').join('')}<th>Obch.</th><th>Poznámka</th></tr></thead><tbody>${
      order.map(v => {
        const vi = info.get(v), inn = vi.inn;
        const af = plan.after.get(v);
        return `<tr class="${inn ? '' : 'off'}"><td><input type="checkbox" data-vid="${v.id}"${inn ? ' checked' : ''}${vi.small ? ' disabled title="Malá vesnice – vynechává se (limit bodů je v nastavení)"' : ''}></td>
          <td data-l="Vesnice">${plan.prio.has(v.id) && inn ? '<span title="Upřednostněná skupina – plní se výš než ostatní">⭐</span> ' : ''}${esc(v.name)} <span class="o">(${v.x}|${v.y})</span>${vi.recvOnly && inn ? ` <span class="o" title="Malá vesnice (${fmt(v.points)} bodů, limit ${fmt(cfg.smallLimit)}): balanc do ní posílá, ale nic z ní nebere.">🏠 jen příjem</span>` : ''}${vi.keep && inn ? ` <span class="o" title="Malá vesnice (${fmt(v.points)} bodů, limit ${fmt(cfg.smallLimit)}): balanc ji doplňuje a pryč z ní posílá jen to, co má nad ${cfg.smallKeep} % skladu.">🏠 drží ${cfg.smallKeep} %</span>` : ''}</td>
          <td class="n" data-l="Sklad">${fmt(v.storage)}</td>
          ${RES.map(r => `<td data-l="${RES_NAME[r]}">${bar(pct(v[r], v.storage), r)}${pct(v[r], v.storage)} %` +
            (af && inn ? ` → <b class="${vi.st[r] ? 'bad' : 'good'}">${pct(af[r], v.storage)} %${vi.st[r] > 0 ? ' ▲' : vi.st[r] < 0 ? ' ▼' : ''}</b>` : '') +
            (v.inc && v.inc[r] ? ` <span class="o" title="Na cestě do vesnice">🚚 +${fmt(v.inc[r])}</span>` : '') + '</td>').join('')}
          <td class="n" data-l="Obchodníci">${v.merchants ?? '?'}${v.merchantsAll ? '/' + v.merchantsAll : ''}</td>
          <td class="note"${vi.note ? ' data-l="Proč"' : ''}>${esc(vi.note)}</td></tr>`;
      }).join('')}</tbody></table>`;
    vlist.querySelectorAll('[data-vid]').forEach(cb => {
      cb.onchange = () => {
        const s = new Set(cfg.off.map(Number));
        if (cb.checked) s.delete(+cb.dataset.vid); else s.add(+cb.dataset.vid);
        cfg.off = [...s]; saveCfg(); replan();
      };
    });

    // zásilky
    slist.innerHTML = plan.ships.length ? `<table><thead><tr><th>Z vesnice</th><th>Do vesnice</th><th>Vzdál.</th><th>Pošle se</th><th>Obch.</th><th></th></tr></thead><tbody>${
      plan.ships.map(s => {
        const st = sent.get(s.key);
        const cls = st === 'ok' ? 'ok' : st && st.startsWith('err') ? 'err' : '';
        return `<tr class="${cls}" data-key="${s.key}">
          <td data-l="Z">${esc(s.v.name)} <span class="o">(${s.v.x}|${s.v.y})</span></td>
          <td data-l="Do">${esc(s.to.name)} <span class="o">(${s.to.x}|${s.to.y})</span></td>
          <td class="n" data-l="Vzdálenost">${s.d.toFixed(1)}</td>
          <td data-l="Pošle se">${RES.filter(r => s.send[r]).map(r => `<span class="ic" style="background:${RES_COLOR[r]}"></span>${fmt(s.send[r])}`).join(' ')}` +
            (s.note ? ` <span class="why">✂ ${esc(s.note)}</span>` : '') + `</td>
          <td class="n" data-l="Obchodníci">${s.merchants}</td>
          <td>${st === 'ok' ? '✅' : st ? `❌ <span class="why">${esc(st.slice(4))}</span>` : `<button type="button" class="btn" data-send="${s.key}">Poslat</button>`}</td></tr>`;
      }).join('')}</tbody></table>` : '';
    slist.querySelectorAll('[data-send]').forEach(b => {
      b.onclick = () => { const s = plan.ships.find(x => x.key === b.dataset.send); if (s) doSend(s); };
    });
    updateButtons();
  }

  // řádek souhrnu: co je na cestě do vesnic a odkud to skript ví
  function wayHtml() {
    const tot = { wood: 0, stone: 0, iron: 0 };
    for (const v of villages) for (const r of RES) tot[r] += (v.inc && v.inc[r]) || 0;
    const any = RES.some(r => tot[r] > 0);
    const list = RES.map(r => `${RES_NAME[r]} ${fmt(tot[r])}`).join(' · ');
    if (inc.source === 'overview') {
      return any ? `<div>🚚 Na cestě do vesnic: <b>${list}</b> – počítá se, jako by už dorazilo (u vesnic značka 🚚).</div>`
        : '<div class="o">🚚 Na cestě do vesnic teď nic není.</div>';
    }
    return '<div class="o">🚚 V přehledu transportů jsem nic nenašel – počítám jen se zásilkami, které poslaly moje skripty' +
      (any ? `: <b>${list}</b>` : ' (teď žádné)') + '.</div>';
  }

  const nextShip = () => plan.ships.find(s => !sent.has(s.key));
  const failedCount = () => plan.ships.filter(s => String(sent.get(s.key) || '').startsWith('err')).length;

  function updateButtons() {
    if (!ui) return;
    const left = plan.ships.filter(s => !sent.has(s.key)).length;
    const nx = nextShip();
    ui.w.querySelectorAll('tr.next').forEach(tr => tr.classList.remove('next'));
    if (nx) { const tr = ui.w.querySelector(`tr[data-key="${nx.key}"]`); if (tr) tr.classList.add('next'); }
    const b = ui.q('[data-next]');
    b.disabled = !nx || busy || sendingAll;
    b.textContent = nx ? `▶ Poslat další (${left})` : '▶ Poslat další';
    const a = ui.q('[data-sendall]');
    a.disabled = !sendingAll && !nx;
    a.textContent = sendingAll ? '⏹ Zastavit' : nx ? `⏩ Poslat vše (${left})` : '⏩ Poslat vše';
    a.style.background = sendingAll ? '#8b0000' : '';
    a.style.color = sendingAll ? '#fff' : '';
  }

  async function doSend(s) {
    if (busy) return { ok: false, msg: 'busy' };
    busy = true;
    updateButtons();
    setStatus(`Posílám ${s.v.name} → ${s.to.name}…`);
    const res = await sendShip(s);
    sent.set(s.key, res.ok ? 'ok' : 'err:' + res.msg);
    if (res.ok) {
      // odečíst / přičíst, ať další výpočty sedí
      // odečíst odesílateli, příjemci připsat jako „na cestě“
      if (!s.to.inc) s.to.inc = { wood: 0, stone: 0, iron: 0 };
      for (const r of RES) { s.v[r] = Math.max(0, (s.v[r] || 0) - s.send[r]); s.to.inc[r] += s.send[r]; }
      s.v.merchants = Math.max(0, (s.v.merchants || 0) - s.merchants);
      trackWay(s);
    }
    // chyba, která není ochrana proti botům: ověřit skutečný stav vesnice a zásilky z ní upravit
    if (!res.ok && !/bot|ochran|captcha/i.test(res.msg)) {
      try { await fitSourceAfterFail(s, res.msg); } catch (e) { /* zůstane ❌ */ }
    }
    busy = false;
    setStatus((res.ok ? '✅ ' : '❌ ') + `${s.v.name} → ${s.to.name}: ${res.msg}` + (!res.ok && !sent.has(s.key) ? ' – zásilka upravena, zkusí se znovu' : ''));
    if (!sendingAll) gameMsg(`${s.v.name} → ${s.to.name}: ${res.msg}`, !res.ok);
    render();
    return res;
  }

  function sendNext() { const nx = nextShip(); if (nx) doSend(nx); }

  async function sendAll() {
    if (sendingAll) { sendingAll = false; setStatus('Zastavuji…'); return; }
    if (busy) return;
    // údaje starší než 5 minut: napřed načíst znovu, ať se neposílá podle starého stavu
    if (Date.now() - loadedAt > STALE_MS) {
      await reload();
      if (/⚠️/.test(ui.q('[data-st]').textContent)) return;
    }
    const todo = plan.ships.filter(s => !sent.has(s.key));
    if (!todo.length) return;
    const pMin = Math.min(cfg.pauseMin, cfg.pauseMax), pMax = Math.max(cfg.pauseMin, cfg.pauseMax);
    sendingAll = true;
    render();
    let fails = 0, done = 0, bad = 0;
    while (sendingAll) {
      const nx = nextShip();
      if (!nx) break;
      const res = await doSend(nx);
      if (res.ok) { done++; fails = 0; }
      else if (!sent.has(nx.key)) { /* zásilka se upravila podle skutečného stavu vesnice a zkusí se znovu */ }
      else {
        bad++; fails++;
        if (/bot|ochran|captcha/i.test(res.msg)) { setStatus('⚠️ Ochrana proti botům – zastaveno. Vyřeš ji ve hře.'); break; }
        if (fails >= 3) { setStatus('⚠️ 3 chyby po sobě – zastaveno: ' + res.msg); break; }
      }
      if (sendingAll && nextShip()) {
        const end = Date.now() + (pMin + Math.random() * (pMax - pMin)) * 1000;
        while (sendingAll && Date.now() < end) {
          setStatus(`⏩ Odesláno ${done}/${todo.length}${bad ? ` (chyb ${bad})` : ''} · další za ${Math.ceil((end - Date.now()) / 1000)} s…`);
          await sleep(Math.min(500, Math.max(0, end - Date.now())));
        }
      }
    }
    const stopped = !sendingAll;
    sendingAll = false;
    bad = failedCount();   // i zásilky, které po ověření stavu vesnice nešly poslat vůbec
    const msg = `${stopped ? 'Zastaveno' : 'Hotovo'} – odesláno ${done} zásilek` + (bad ? `, ${bad} se nepovedlo (důvod je u nich v seznamu)` : '') + '.';
    if (!/⚠️/.test(ui.q('[data-st]').textContent)) setStatus((bad ? '⚠️ ' : '✅ ') + msg);
    gameMsg(msg, bad > 0);
    render();
  }

  function open() {
    if (!ui) build();
    ui.w.style.display = 'flex';
    if (!villages.length) reload(); else render();
  }

  // ================= START =================
  // z rychlé volby: okno se otevře hned; další kliknutí ho jen znovu otevře
  window.__dkBalanc = { open };
  // v Tampermonkey: tlačítko vlevo dole, okno se otevře až po kliknutí
  function injectButton() {
    if (document.getElementById('dkb-btn') || !document.body) return;
    const btn = document.createElement('button');
    btn.id = 'dkb-btn';
    btn.type = 'button';
    btn.textContent = '⚖️ Balanc';
    btn.style.cssText = 'position:fixed;left:10px;bottom:52px;z-index:99998;padding:8px 12px;font:bold 14px Verdana,Arial;background:#c1a264;' +
      'border:1px solid #7d510f;border-radius:6px;color:#3b2504;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.35)';
    btn.onclick = open;
    document.body.appendChild(btn);
  }
  if (!FROM_TM) open();   // z rychlé volby: rovnou otevřít okno
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectButton);
  else injectButton();
})();
