// ==UserScript==
// @name         DK – Hromadné posílání surovin
// @namespace    kenji.dk
// @version      2.0
// @description  Hromadné posílání surovin do jedné vesnice (např. na ražení mincí). Skupiny ze hry určují, ze kterých vesnic se posílá, a kolik v nich zůstane na rekrut. Každé odeslání potvrzuješ kliknutím.
// @match        https://*.divokekmeny.cz/game.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==
//
// Jeden soubor pro obojí (stejný kód na PC i na telefonu):
//  • z rychlé volby (i na telefonu) – okno se rovnou otevře:
//      javascript:$.getScript('https://kenjias8.github.io/dk-skripty/suroviny.js');void(0);
//  • v Tampermonkey – přidá tlačítko „💰 Suroviny“ vlevo dole.
// Každé kliknutí na „Poslat další“ = jedno odeslání z jedné vesnice.
// Verze se skupinami (5.12.2026): řádek „Posílat ze skupin“ určuje, ze kterých vesnic se posílá.
// Rezerva na rekrut (7.12.2026): ve vesnicích zaškrtnutých skupin zůstane zadané množství dřeva / hlíny / železa.

(function () {
  'use strict';

  const FROM_TM = typeof GM_info !== 'undefined';   // spuštěno z Tampermonkey (jinak z rychlé volby)
  const gd = window.game_data;
  if (!gd || !gd.player) { if (!FROM_TM) alert('Spusť to ve hře (Divoké kmeny).'); return; }
  // druhé kliknutí v rychlé volbě jen znovu otevře okno
  if (window.__dkSuroviny && window.__dkSuroviny.open) { window.__dkSuroviny.open(); return; }

  // ================= NASTAVENÍ =================
  const LS_KEY = 'dkSuroviny_' + gd.world;
  const DEFAULTS = {
    targetId: 0,          // cílová vesnice (id)
    targetCoord: '',      // nebo souřadnice cizí vesnice (např. spoluhráče)
    off: [],              // vesnice, ze kterých se NEposílá (id) – noví členové jsou tak automaticky zapnutí
    ratio: 'third',       // third = 1/3 každé suroviny, coin = poměr na mince (28 000 : 30 000 : 25 000)
    reserve: 0,           // kolik surovin každého druhu nechat ve zdrojové vesnici
    recOn: true,          // rezerva na rekrut zapnutá (platí jen ve vesnicích zaškrtnutých skupin)
    recWood: 20000,       // … kolik tam nechat dřeva
    recStone: 15000,      // … hlíny
    recIron: 20000,       // … železa
    recGroups: [],        // skupiny ze hry, kde se rekrutuje (id)
    recAll: false,        // rezerva na rekrut ve všech vesnicích
    cap: 1000,            // nosnost jednoho obchodníka
    redistribute: false,  // když jedné suroviny chybí, dorovnat ostatními
    noOverflow: true,     // nepřeplnit sklad cílové vesnice (jen vlastní cíl)
    minSend: 1000,        // menší zásilky neposílat
    pauseMin: 10,         // „Poslat vše“: náhodná pauza mezi zásilkami od … (s)
    pauseMax: 20,         // … do (s)
    maxTotal: 0,          // „Max. poslat“: strop na součet všech tří surovin v jednom kole (0 = bez limitu)
    maxMode: 'prop',      // jak limit rozdělit: prop = každá vesnice stejný díl toho, co může; even = z každé vesnice stejně
  };
  const COIN = { wood: 28000, stone: 30000, iron: 25000 };   // cena 1 mince na CZ světech
  const RES = ['wood', 'stone', 'iron'];
  const RES_NAME = { wood: 'Dřevo', stone: 'Hlína', iron: 'Železo' };
  const REQ_DELAY_MS = 250;

  // ================= POMOCNÉ =================
  const $ = (s, r = document) => r.querySelector(s);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Math.round(n || 0).toLocaleString('cs-CZ');
  const num = t => { const n = parseInt(String(t || '').replace(/[^\d]/g, ''), 10); return isNaN(n) ? 0 : n; };
  const coordRe = /(\d{1,3})\|(\d{1,3})/;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function loadCfg() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(LS_KEY) || '{}')); }
    catch (e) { return { ...DEFAULTS }; }
  }
  const cfg = loadCfg();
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
    let extra = () => [];   // další skupiny, jejichž vesnice je potřeba znát (rezerva na rekrut)
    async function ensure(onProgress) {
      const want = [...new Set([...sel(), ...extra()])].filter(id => !sets.get(id));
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
    return { load, allowed, blocked, render, get active() { return sel().length > 0; }, _sets: sets,
      ensure, groups: () => list, note: () => note, isLoading: () => loading > 0,
      setExtra(fn) { extra = fn; },
      // je vesnice ve skupině? true / false; null = vesnice skupiny se (ještě) nepodařilo načíst
      member(gid, vid) { const st = sets.get(gid); return st ? st.has(+vid) : null; },
      size(gid) { const st = sets.get(gid); return st ? st.size : null; },
      failed(gid) { return sets.has(gid) && !sets.get(gid); } };
  })();


  // „Max. poslat“: kolik už se v tomto kole do cíle odeslalo. Ukládá se, aby limit platil i po znovunačtení stránky
  // nebo vesnic. Nové kolo: tlačítko „↺ Počítat od nuly“, jiný cíl, smazání limitu, nebo samo hodinu po poslední zásilce.
  const SPENT_KEY = 'dkSuroviny_spent_' + gd.world;
  const SPENT_TTL_MS = 60 * 60 * 1000;
  let spent = { target: 0, total: 0, at: 0 };
  try { spent = Object.assign(spent, JSON.parse(localStorage.getItem(SPENT_KEY) || '{}')); } catch (e) { /* nic */ }
  const saveSpent = () => { try { localStorage.setItem(SPENT_KEY, JSON.stringify(spent)); } catch (e) { /* nic */ } };
  const spentFor = t => (t && t.id && spent.target === t.id && Date.now() - (spent.at || 0) < SPENT_TTL_MS ? Math.max(0, Number(spent.total) || 0) : 0);
  function addSpent(t, amount) {
    if (spent.target !== t.id) spent = { target: t.id, total: 0, at: 0 };
    spent.total = spentFor(t) + amount; spent.at = Date.now();
    saveSpent();
  }
  function resetSpent() { spent = { target: 0, total: 0, at: 0 }; saveSpent(); }

  // „500k“, „1,5m“, „500 000“, „500.000“ -> číslo
  function parseAmount(text) {
    const t = String(text || '').toLowerCase().replace(/\s/g, '');
    const m = /^(\d+(?:[.,]\d+)*)(k|m)?/.exec(t);
    if (!m) return 0;
    if (!m[2]) return Math.round(Number(m[1].replace(/[.,]/g, '')) || 0);
    return Math.round((Number(m[1].replace(',', '.')) || 0) * (m[2] === 'k' ? 1e3 : 1e6));
  }

  function gameMsg(text, isError) {
    try {
      if (window.UI) { isError ? window.UI.ErrorMessage(text, 4000) : window.UI.SuccessMessage(text, 2500); return; }
    } catch (e) { /* nic */ }
    console.log('[DK Suroviny] ' + text);
  }

  function gameUrl(params) {
    const u = new URL('/game.php', location.origin);
    u.searchParams.set('village', gd.village.id);
    const t = new URLSearchParams(location.search).get('t');   // zástup
    if (t) u.searchParams.set('t', t);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  async function fetchDoc(params) {
    const r = await fetch(gameUrl(params), { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
    if (doc.querySelector('#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection')) {
      throw new Error('Hra ukázala ochranu proti botům – vyřeš ji ve hře a načti znovu.');
    }
    return doc;
  }

  // ================= NAČTENÍ VESNIC =================
  // číslo suroviny v řádku: buď je přímo v prvku s třídou (.res.wood), nebo hned ZA ikonkou (.icon.header.wood)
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

  // 1) Přehledy → Produkce (všechny vesnice jedním načtením)
  function parseProduction(doc) {
    const table = doc.querySelector('#production_table') || [...doc.querySelectorAll('table')].find(t => t.querySelector('.res.wood, .wood'));
    if (!table) return null;
    const out = [];
    for (const row of table.querySelectorAll('tr')) {
      if (row.querySelector('th')) continue;
      const link = row.querySelector('a[href*="village="]');
      const label = row.querySelector('.quickedit-label') || link;
      const head = label ? label.textContent : row.cells[0] ? row.cells[0].textContent : '';
      const cm = coordRe.exec(head);
      if (!cm) continue;
      let id = 0;
      const dataId = row.querySelector('[data-id]');
      if (dataId) id = num(dataId.getAttribute('data-id'));
      if (!id && link) { const m = /village=(\d+)/.exec(link.getAttribute('href')); if (m) id = +m[1]; }
      if (!id) continue;

      const res = {};
      for (const r of RES) res[r] = resValue(row, r);
      if (RES.some(r => res[r] == null)) {
        // záloha: buňka se třemi čísly za sebou (tisíce oddělené tečkou)
        for (const c of row.cells) {
          const nums = (c.textContent.match(/\d+(?:\.\d{3})*/g) || []).map(num);
          if (nums.length === 3 && !c.textContent.includes('/')) { [res.wood, res.stone, res.iron] = nums; break; }
        }
      }
      let merchants = null, merchantsAll = null, storage = null;
      for (const c of row.cells) {
        const t = c.textContent.replace(/\s+/g, '');
        const mm = /^(\d+)\/(\d+)$/.exec(t);
        if (mm && c.querySelector('a[href*="market"]')) { merchants = +mm[1]; merchantsAll = +mm[2]; }
      }
      if (merchants == null) {
        // obchodníci bez odkazu: první buňka „x/y“, kde y je malé číslo (selský dvůr má tisíce)
        for (const c of row.cells) {
          const mm = /^(\d+)\/(\d+)$/.exec(c.textContent.replace(/[\s.]/g, ''));
          if (mm && +mm[2] <= 300) { merchants = +mm[1]; merchantsAll = +mm[2]; break; }
        }
      }
      // sklad: samostatné číslo v buňce s ikonkou skladu
      for (const c of row.cells) {
        if (c.querySelector('img[src*="storage"], .icon.header.ressources, [class*="storage"]') || /sklad/i.test(c.getAttribute('title') || '')) {
          const n = num(c.textContent); if (n) storage = n;
        }
      }
      if (storage == null) {
        const idx = [...(table.querySelector('tr') || { cells: [] }).cells]
          .findIndex(th => /sklad|storage|kapacita/i.test(th.textContent) || th.querySelector('img[src*="storage"]'));
        if (idx >= 0 && row.cells[idx]) storage = num(row.cells[idx].textContent);
      }
      out.push({ id, name: head.replace(/\s*\(\d{1,3}\|\d{1,3}\).*$/, '').trim(), x: +cm[1], y: +cm[2], ...res, merchants, merchantsAll, storage });
    }
    return out.length ? out : null;
  }

  // 2) Záloha: tržiště každé vesnice zvlášť
  async function loadViaMarket(ids, onProgress) {
    const out = [];
    for (let i = 0; i < ids.length; i++) {
      const v = ids[i];
      onProgress && onProgress(`Tržiště ${i + 1}/${ids.length}…`);
      try {
        const u = new URL('/game.php', location.origin);
        u.searchParams.set('village', v.id); u.searchParams.set('screen', 'market'); u.searchParams.set('mode', 'send');
        const r = await fetch(u, { credentials: 'include' });
        const html = await r.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        if (doc.querySelector('#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection')) {
          throw new Error('Hra ukázala ochranu proti botům – vyřeš ji ve hře a načti znovu.');
        }
        const g = parseGameData(html);
        const gv = g && g.village;
        const res = {};
        for (const k of RES) {
          const el = doc.querySelector('#' + k);
          res[k] = gv && gv[k] != null ? Math.floor(gv[k]) : (el ? num(el.textContent) : (v[k] || 0));
        }
        const st = doc.querySelector('#storage');
        const mer = doc.querySelector('#market_merchant_available_count');
        const merAll = doc.querySelector('#market_merchant_total_count');
        out.push({ ...v, ...res,
          storage: gv && gv.storage_max ? Math.floor(gv.storage_max) : (st ? num(st.textContent) : v.storage ?? null),
          merchants: mer ? num(mer.textContent) : (v.merchants ?? 0),
          merchantsAll: merAll ? num(merAll.textContent) : (v.merchantsAll ?? null) });
      } catch (e) {
        if (/botům/.test(e.message)) throw e;
        out.push({ ...v, wood: 0, stone: 0, iron: 0, merchants: v.merchants ?? 0, err: e.message });
      }
      await sleep(REQ_DELAY_MS);
    }
    return out;
  }

  let villages = [];      // moje vesnice
  let worldIdx = null;    // "x|y" -> {id, name, owner}

  async function loadVillages(onProgress) {
    onProgress && onProgress('Načítám přehled produkce…');
    let list = null;
    try { list = parseProduction(await fetchDoc({ screen: 'overview_villages', mode: 'prod', page: -1 })); }
    catch (e) { if (/botům/.test(e.message)) throw e; }
    // kontrola: sedí suroviny z přehledu s aktuální vesnicí (game_data)? Když ne, přehled má jiný formát (např. v aplikaci)
    const cur = list && list.find(v => v.id === +gd.village.id);
    const gv = gd.village || {};
    const resBroken = list && (list.every(v => !v.wood && !v.stone && !v.iron) ||
      (cur && (gv.wood > 1000 || gv.stone > 1000 || gv.iron > 1000) &&
        RES.some(r => gv[r] != null && Math.abs((cur[r] || 0) - gv[r]) > Math.max(2000, gv[r] * 0.2))));
    if (!list || resBroken || list.some(v => v.merchants == null)) {
      // suroviny každé vesnice přímo z dat hry (tržiště vesnice); obchodníky z přehledu si nechá
      const idx = list ? null : await loadWorld();
      const mine = list || [...idx.values()].filter(v => v.owner === +gd.player.id).map(v => ({ id: v.id, name: v.name, x: v.x, y: v.y }));
      list = await loadViaMarket(mine, onProgress);
    }
    villages = list;
    return list;
  }

  async function loadWorld() {
    if (worldIdx) return worldIdx;
    const r = await fetch('/map/village.txt', { credentials: 'include' });
    const txt = await r.text();
    worldIdx = new Map();
    for (const line of txt.split('\n')) {
      const p = line.split(',');
      if (p.length < 5) continue;
      let name = p[1];
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { /* nic */ }
      worldIdx.set(p[2] + '|' + p[3], { id: +p[0], name, x: +p[2], y: +p[3], owner: +p[4] });
    }
    return worldIdx;
  }

  // ================= VÝPOČET ZÁSILEK =================
  function ratioOf() {
    return cfg.ratio === 'coin' ? COIN : { wood: 1, stone: 1, iron: 1 };
  }

  // cílová vesnice: vlastní (s daty o skladu) nebo cizí podle souřadnic
  function currentTarget() {
    if (cfg.targetCoord) {
      const m = coordRe.exec(cfg.targetCoord);
      if (!m) return null;
      const key = m[1] + '|' + m[2];
      const own = villages.find(v => v.x + '|' + v.y === key);
      if (own) return own;
      const w = worldIdx && worldIdx.get(key);
      return w ? { id: w.id, name: w.name, x: w.x, y: w.y, foreign: true } : { id: 0, name: '?', x: +m[1], y: +m[2], foreign: true, unknown: true };
    }
    return villages.find(v => v.id === cfg.targetId) || null;
  }

  function computePlan() {
    const target = currentTarget();
    if (!target) return { target: null, rows: [] };
    const off = new Set(cfg.off.map(Number));
    const ratio = ratioOf();
    const R = RES.reduce((s, r) => s + ratio[r], 0);
    // volné místo ve skladu cíle (jen u vlastní vesnice, kde známe sklad)
    const free = {};
    const canLimit = cfg.noOverflow && !target.foreign && target.storage;
    for (const r of RES) free[r] = canLimit ? Math.max(0, target.storage - (target[r] || 0)) : Infinity;

    const rows = villages
      .filter(v => v.id !== target.id)
      .map(v => ({ v, d: dist(v, target) }))
      .sort((a, b) => a.d - b.d)   // nejbližší první = dorazí nejdřív
      .map(({ v, d }) => {
        const row = { v, d, on: !off.has(v.id), send: { wood: 0, stone: 0, iron: 0 }, total: 0, merchants: 0, note: '' };
        if (!row.on) return row;
        if (srcGroups.blocked(v.id)) { row.note = 'mimo skupiny, ze kterých se posílá'; return row; }
        // v tomto kole už odesláno (nebo chyba) – znovu se nepočítá a z limitu nic neubírá
        if (sent.has(v.id)) { row.done = true; return row; }
        const cap = (v.merchants || 0) * cfg.cap;
        if (!cap) { row.note = 'žádní volní obchodníci'; return row; }
        const avail = {}, keep = reserveOf(v);
        row.rec = recApplies(v.id);   // ve vesnici zůstává rezerva na rekrut
        for (const r of RES) avail[r] = Math.max(0, (v[r] || 0) - keep[r]);
        // rozdělení kapacity podle poměru
        const s = {};
        for (const r of RES) s[r] = Math.min(Math.floor(cap * ratio[r] / R), avail[r], free[r]);
        if (cfg.redistribute) {
          // zbytek kapacity doplnit surovinami, kterých je dost
          let left = cap - RES.reduce((a, r) => a + s[r], 0);
          for (let guard = 0; left > 0 && guard < 5; guard++) {
            const room = RES.filter(r => Math.min(avail[r], free[r]) > s[r]);
            if (!room.length) break;
            const per = Math.floor(left / room.length);
            if (per <= 0) break;
            for (const r of room) { const add = Math.min(per, Math.min(avail[r], free[r]) - s[r]); s[r] += add; left -= add; }
          }
        }
        for (const r of RES) s[r] = Math.max(0, Math.floor(s[r] / 100) * 100);   // na stovky
        const total = RES.reduce((a, r) => a + s[r], 0);
        if (total < cfg.minSend) { row.note = total ? `méně než ${fmt(cfg.minSend)}` : (RES.every(r => avail[r] <= 0) ? 'nemá suroviny' : 'sklad cíle je plný'); return row; }
        row.send = s; row.total = total; row.merchants = Math.ceil(total / cfg.cap);
        for (const r of RES) free[r] -= s[r];
        return row;
      });

    // „Max. poslat“: strop na součet surovin; když vesnice můžou poslat víc, rozdělí se mezi ně
    const sumRows = () => rows.reduce((a, r) => a + r.total, 0);
    const lim = { on: cfg.maxTotal > 0, max: cfg.maxTotal, spent: spentFor(target), left: Infinity, full: sumRows(), cut: false };
    if (lim.on) {
      lim.left = Math.max(0, lim.max - lim.spent);
      if (lim.full > lim.left) { applyLimit(rows, lim.left); lim.cut = true; }
    }
    lim.planned = sumRows();
    return { target, rows, canLimit, lim };
  }

  // díly jednotlivých vesnic tak, aby součet nepřekročil limit
  function limitShares(tot, budget) {
    const sum = tot.reduce((a, b) => a + b, 0);
    if (sum <= budget) return tot.slice();
    if (cfg.maxMode === 'even') {
      // rovným dílem: z každé vesnice stejně; co menší vesnice nemá, doplatí ostatní
      const order = tot.map((t, i) => i).sort((a, b) => tot[a] - tot[b]);
      const out = new Array(tot.length);
      let left = budget;
      order.forEach((i, k) => { out[i] = Math.min(tot[i], left / (tot.length - k)); left -= out[i]; });
      return out;
    }
    return tot.map(t => t * budget / sum);   // poměrně: každá vesnice stejný díl toho, co může poslat
  }

  function applyLimit(rows, budget) {
    const B = Math.floor(budget / 100) * 100;
    const minRow = Math.max(100, Math.ceil(cfg.minSend / 100) * 100);
    const drop = (r, note) => { r.send = { wood: 0, stone: 0, iron: 0 }; r.total = 0; r.merchants = 0; r.note = note; };
    const act = rows.filter(r => r.total > 0);
    let share = [];
    while (act.length) {
      share = limitShares(act.map(r => r.total), B);
      // díl menší než min. zásilka: vyřadit vesnici s nejmenším dílem (při shodě tu nejvzdálenější) a rozdělit znovu
      let worst = -1;
      for (let i = 0; i < act.length; i++) if (share[i] < minRow && (worst < 0 || share[i] <= share[worst])) worst = i;
      if (worst < 0) break;
      drop(act[worst], B < minRow ? 'limit je vyčerpaný' : 'nevešla se do limitu');
      act.splice(worst, 1);
    }
    if (!act.length) return;
    // součty na stovky; zbytek po zaokrouhlení dostanou vesnice, které o něj přišly nejvíc
    const tot = share.map(x => Math.floor(x / 100 + 1e-9) * 100);
    let left = B - tot.reduce((a, b) => a + b, 0);
    const byRest = act.map((r, i) => i).sort((a, b) => (share[b] - tot[b]) - (share[a] - tot[a]));
    for (const i of byRest) { if (left < 100) break; if (tot[i] + 100 <= act[i].total) { tot[i] += 100; left -= 100; } }
    act.forEach((r, i) => {
      if (tot[i] >= r.total) return;                       // tahle vesnice posílá všechno, co může
      // suroviny ve stejném poměru jako původní zásilka, na stovky
      const ideal = {}, s = {};
      for (const k of RES) { ideal[k] = r.send[k] * tot[i] / r.total; s[k] = Math.floor(ideal[k] / 100 + 1e-9) * 100; }
      let rest = tot[i] - RES.reduce((a, k) => a + s[k], 0);
      for (const k of RES.slice().sort((a, b) => (ideal[b] - s[b]) - (ideal[a] - s[a]))) {
        if (rest < 100) break;
        if (s[k] + 100 <= r.send[k]) { s[k] += 100; rest -= 100; }
      }
      r.send = s;
      r.total = RES.reduce((a, k) => a + s[k], 0);
      r.merchants = Math.ceil(r.total / cfg.cap);
      r.limited = true;
    });
  }

  // ================= ODESLÁNÍ =================
  // Jedno kliknutí = jedno odeslání z jedné vesnice (stejně jako tlačítko „Poslat“ na tržišti).
  const sent = new Map();      // id zdrojové vesnice -> 'ok' | 'err:…'
  const sentAmt = new Map();   // id zdrojové vesnice -> co se z ní odeslalo
  const clearSent = () => { sent.clear(); sentAmt.clear(); };

  function sendRow(row, target) {
    return new Promise((resolve) => {
      if (!window.TribalWars || typeof window.TribalWars.post !== 'function') {
        resolve({ ok: false, msg: 'Hra nenabízí odeslání (TribalWars.post) – načti stránku hry znovu.' });
        return;
      }
      const data = { target_id: target.id, wood: row.send.wood, stone: row.send.stone, iron: row.send.iron };
      try {
        window.TribalWars.post('market', { ajaxaction: 'map_send', village: row.v.id }, data,
          (resp) => resolve({ ok: true, msg: (resp && resp.message) || 'Odesláno' }),
          (err) => resolve({ ok: false, msg: (err && (err.message || err.error)) || 'Odeslání se nepovedlo' }));
      } catch (e) { resolve({ ok: false, msg: e.message }); }
    });
  }

  // ================= REZERVA NA REKRUT =================
  // Ve vesnicích zaškrtnutých skupin (kde se rekrutuje) zůstane zadané množství dřeva / hlíny / železa.
  // Ostatní vesnice posílají jako dřív (platí pro ně jen obecné „Nechat ve vesnici“).
  const recIds = () => (Array.isArray(cfg.recGroups) ? cfg.recGroups : []).map(Number).filter(id => id > 0);
  srcGroups.setExtra(() => (cfg.recOn !== false && !cfg.recAll ? recIds() : []));
  const recAmount = () => ({ wood: Math.max(0, +cfg.recWood || 0), stone: Math.max(0, +cfg.recStone || 0), iron: Math.max(0, +cfg.recIron || 0) });
  // platí pro vesnici rezerva na rekrut? Když se vesnice skupiny nepodařilo načíst, radši ano (nic se z rekrutu neodveze omylem).
  function recApplies(vid) {
    if (cfg.recOn === false) return false;
    if (cfg.recAll) return true;
    const ids = recIds();
    if (!ids.length) return false;
    let unknown = false;
    for (const g of ids) { const m = srcGroups.member(g, vid); if (m === true) return true; if (m === null) unknown = true; }
    return unknown;
  }
  // kolik které suroviny ve vesnici zůstane
  function reserveOf(v) {
    const base = Math.max(0, +cfg.reserve || 0), out = { wood: base, stone: base, iron: base };
    if (recApplies(v.id)) { const a = recAmount(); for (const r of RES) out[r] = Math.max(base, a[r]); }
    return out;
  }
  function renderRec() {
    const el = ui && ui.q('[data-recrow]');
    if (!el) return;
    if (!villages.length) { el.innerHTML = ''; return; }
    const on = cfg.recOn !== false, ids = new Set(recIds()), list = srcGroups.groups();
    const bad = on && !cfg.recAll ? [...ids].filter(g => srcGroups.failed(g)) : [];
    const pending = on && !cfg.recAll && [...ids].some(g => srcGroups.member(g, 0) === null && !srcGroups.failed(g));
    const n = on ? villages.filter(v => recApplies(v.id)).length : 0;
    const num = (key, title) => `<input type="number" data-rec="${key}" min="0" step="1000" value="${Math.max(0, +cfg[key] || 0)}" style="width:76px" title="${title}"${on ? '' : ' disabled'}>`;
    el.innerHTML = `<label style="white-space:nowrap" title="Ve vesnicích zaškrtnutých skupin zůstane tolik surovin na rekrut – pošle se z nich jen to, co mají navíc. Ostatní vesnice posílají jako dřív."><input type="checkbox" data-recon${on ? ' checked' : ''}> <b>🪖 Nechat na rekrut:</b></label> ` +
      `<span style="white-space:nowrap">dřevo ${num('recWood', 'Kolik dřeva nechat')}</span> <span style="white-space:nowrap">hlína ${num('recStone', 'Kolik hlíny nechat')}</span> <span style="white-space:nowrap">železo ${num('recIron', 'Kolik železa nechat')}</span> ` +
      (!on ? '<span class="o">vypnuto</span>' :
        '<span class="o">ve skupinách:</span> ' +
        `<label style="white-space:nowrap"><input type="checkbox" data-recall${cfg.recAll ? ' checked' : ''}> všechny vesnice</label> ` +
        list.map(g => `<label style="white-space:nowrap"><input type="checkbox" data-recg="${g.id}"${ids.has(g.id) ? ' checked' : ''}${cfg.recAll ? ' disabled' : ''}> ${esc(g.name)}${ids.has(g.id) && !cfg.recAll && srcGroups.size(g.id) != null ? ' <span class="o">(' + srcGroups.size(g.id) + ')</span>' : ''}</label>`).join(' ') +
        (!list.length && !cfg.recAll ? ` <span class="o">${esc(srcGroups.note() || 'žádné skupiny')}</span>` : '') +
        (cfg.recAll ? ` <span class="o">→ rezerva platí ve všech ${villages.length} vesnicích</span>`
          : !ids.size ? ' <span class="o">→ zaškrtni skupinu, kde se rekrutuje (zatím neplatí nikde)</span>'
          : srcGroups.isLoading() || pending ? ' <span class="o">načítám vesnice skupiny…</span>'
          : bad.length ? ` <b style="color:#8b0000">⛔ Vesnice skupiny se nepodařilo načíst – pro jistotu se rezerva nechává ve všech vesnicích. Zkus načíst znovu.</b>`
          : ` <span class="o">→ rezerva platí v ${n} z ${villages.length} vesnic</span>`));
    const again = async () => { render(); try { await srcGroups.ensure(); } catch (e) { /* nic */ } render(); };
    el.querySelector('[data-recon]').onchange = (e) => { cfg.recOn = e.target.checked; saveCfg(); again(); };
    el.querySelectorAll('[data-rec]').forEach(inp => { inp.onchange = () => { cfg[inp.dataset.rec] = Math.max(0, Math.round(Number(inp.value) || 0)); saveCfg(); render(); }; });
    const all = el.querySelector('[data-recall]');
    if (all) all.onchange = () => { cfg.recAll = all.checked; saveCfg(); again(); };
    el.querySelectorAll('[data-recg]').forEach(cb => {
      cb.onchange = () => { const st = new Set(recIds()); if (cb.checked) st.add(+cb.dataset.recg); else st.delete(+cb.dataset.recg); cfg.recGroups = [...st]; saveCfg(); again(); };
    });
  }

  // ================= UI =================
  function injectStyles() {
    const st = document.createElement('style');
    st.textContent = `
      #dks-btn{position:fixed;left:10px;bottom:10px;z-index:99998;padding:8px 12px;font:bold 14px Verdana,Arial;background:#c1a264;
        border:1px solid #7d510f;border-radius:6px;color:#3b2504;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.35)}
      #dks{position:fixed;inset:4vh 3vw;z-index:100001;background:#f4e4bc;border:2px solid #7d510f;border-radius:8px;display:none;flex-direction:column;
        font:13px Verdana,Arial,sans-serif;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #dks .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#c1a264;border-bottom:1px solid #7d510f;border-radius:6px 6px 0 0}
      #dks .hd b{flex:1;font-size:15px}
      #dks .bd{flex:1;overflow:auto;padding:8px 10px}
      #dks .row2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
      #dks select,#dks input[type=text],#dks input[type=number]{font-size:14px;padding:3px}
      #dks .btn{font-size:13px;padding:5px 10px}
      #dks .big{font-size:16px !important;padding:10px 18px !important;font-weight:bold}
      #dks .opts{background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:6px 8px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:6px 14px}
      #dks .sum{background:#fff8e6;border:1px solid #c1a264;border-radius:4px;padding:6px 8px;margin-bottom:8px}
      #dks .o{color:#6b5a3a;font-size:11px}
      #dks .warn{color:#b00000}
      #dks table{width:100%;border-collapse:collapse}
      #dks th{background:#c1a264;padding:4px;text-align:left;white-space:nowrap;position:sticky;top:0}
      #dks td{padding:4px;border-bottom:1px solid #e3d3a6;white-space:nowrap}
      #dks td.n{text-align:right}
      #dks tr.off td{opacity:.45}
      #dks tr.ok td{background:#d8f0c8}
      #dks tr.err td{background:#f6d0c8}
      #dks tr.next td{outline:2px solid #2e7d32;outline-offset:-2px}
      #dks .ft{padding:8px 10px;border-top:1px solid #7d510f;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#ead6a6;border-radius:0 0 6px 6px}
      #dks .ft .st{flex:1;min-width:160px}
      #dks .ic{display:inline-block;width:14px;height:14px;vertical-align:middle;margin-right:2px;border-radius:2px}
      #dks .optbox{margin-bottom:8px;background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:2px 8px}
      #dks .optbox > summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dks .optbox .opts{border:none;background:none;padding:4px 0;margin:0}
      @media (max-width:700px){
        #dks{inset:0;border-radius:0;font-size:12px}
        /* tlačítka hned pod nadpisem – dole je překrývá lišta aplikace (Menu / Hra / Mapa / Účet) */
        #dks .hd{order:-2;padding:6px 8px}
        #dks .ft{order:-1;border-top:none;border-bottom:1px solid #7d510f;border-radius:0;padding:6px 8px;gap:6px}
        #dks .ft .st{flex-basis:100%;order:3;font-size:11px;min-width:0}
        #dks .big{flex:1 1 0;width:auto;font-size:14px !important;padding:8px 6px !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #dks .bd{padding:6px 8px 120px}
        #dks .btn{font-size:12px;padding:4px 8px}
        #dks table,#dks thead,#dks tbody,#dks tr{display:block;width:auto}
        #dks thead{display:none}
        #dks tr{border:1px solid #e3d3a6;border-radius:6px;margin-bottom:4px;padding:3px 6px;background:#fff8e6}
        /* buňky vedle sebe -> karta má 2–3 řádky místo 6 */
        #dks td{display:inline-block;border:none;padding:1px 8px 1px 0;white-space:nowrap;vertical-align:middle}
        #dks td.n{text-align:left}
        #dks td[data-l]::before{content:attr(data-l) ': ';color:#6b5a3a;font-size:10px}
        #dks td:last-child .btn{padding:3px 10px}
        #dks .sum{padding:4px 6px;font-size:12px}
        #dks .sum .o{display:none}
      }`;
    document.head.appendChild(st);
  }

  let ui = null;
  let busy = false;

  function build() {
    injectStyles();

    const w = document.createElement('div');
    w.id = 'dks';
    w.innerHTML = `
      <div class="hd"><b>💰 Hromadné posílání surovin</b><button type="button" class="btn" data-close>✖</button></div>
      <div class="bd">
        <div class="row2"><b>Cíl:</b>
          <select data-target style="max-width:260px"></select>
          <span>nebo souřadnice</span><input type="text" data-tcoord placeholder="500|500" style="width:80px">
          <span class="o" data-tinfo></span>
        </div>
        <div class="row2"><b>Max. poslat:</b>
          <input type="text" inputmode="numeric" data-max placeholder="bez limitu" style="width:110px">
          <span class="o">surovin celkem – prázdné = bez limitu, jde napsat i 500k</span>
        </div>
        <details class="optbox"><summary>⚙️ Nastavení</summary>
          <div class="opts">
          <label>Poměr <select data-ratio><option value="third">1/3 dřevo · 1/3 hlína · 1/3 železo</option><option value="coin">na mince (28 : 30 : 25)</option></select></label>
          <label>Nechat ve vesnici <input type="number" data-reserve min="0" step="1000" style="width:80px"> každé</label>
          <label>Nosnost obchodníka <input type="number" data-cap min="100" step="100" style="width:70px"></label>
          <label>Min. zásilka <input type="number" data-min min="0" step="500" style="width:70px"></label>
          <label><input type="checkbox" data-redis> dorovnat, když jedné suroviny chybí</label>
          <label><input type="checkbox" data-noover> nepřeplnit sklad cíle</label>
          <label>Limit „Max. poslat“ rozdělit <select data-maxmode><option value="prop">poměrně – každá vesnice stejný díl toho, co může</option><option value="even">rovným dílem – z každé vesnice stejně</option></select></label>
          <label>Pauza u „Poslat vše“ <input type="number" data-pmin min="0" step="1" style="width:50px"> – <input type="number" data-pmax min="0" step="1" style="width:50px"> s (náhodně)</label>
        </div>
        </details>
        <div class="row2">
          <button type="button" class="btn" data-load>🔄 Načíst vesnice</button>
          <button type="button" class="btn" data-all>✔ všechny</button>
          <button type="button" class="btn" data-none>✖ žádná</button>
        </div>
<div data-sgrow style="display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;margin-bottom:8px"></div>
        <div data-recrow style="display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;margin-bottom:8px"></div>
        <div class="sum" data-sum>Klikni na „Načíst vesnice“.</div>
        <div data-list></div>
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
    ui.q('[data-all]').onclick = () => { cfg.off = []; saveCfg(); render(); };
    ui.q('[data-none]').onclick = () => { cfg.off = villages.map(v => v.id); saveCfg(); render(); };

    const bindNum = (sel, key, min) => {
      const el = ui.q(sel);
      el.value = cfg[key];
      el.onchange = () => { cfg[key] = Math.max(min, Math.round(Number(el.value) || 0)); el.value = cfg[key]; saveCfg(); render(); };
    };
    bindNum('[data-reserve]', 'reserve', 0);
    bindNum('[data-cap]', 'cap', 100);
    bindNum('[data-min]', 'minSend', 0);
    bindNum('[data-pmin]', 'pauseMin', 0);
    bindNum('[data-pmax]', 'pauseMax', 0);
    const bindChk = (sel, key) => { const el = ui.q(sel); el.checked = !!cfg[key]; el.onchange = () => { cfg[key] = el.checked; saveCfg(); render(); }; };
    bindChk('[data-redis]', 'redistribute');
    bindChk('[data-noover]', 'noOverflow');
    const mx = ui.q('[data-max]');
    mx.value = cfg.maxTotal > 0 ? fmt(cfg.maxTotal) : '';
    mx.onchange = () => { cfg.maxTotal = Math.max(0, parseAmount(mx.value)); if (!cfg.maxTotal) resetSpent(); mx.value = cfg.maxTotal > 0 ? fmt(cfg.maxTotal) : ''; saveCfg(); render(); };
    const mmode = ui.q('[data-maxmode]');
    mmode.value = cfg.maxMode === 'even' ? 'even' : 'prop';
    mmode.onchange = () => { cfg.maxMode = mmode.value; saveCfg(); render(); };
    const ratio = ui.q('[data-ratio]');
    ratio.value = cfg.ratio;
    ratio.onchange = () => { cfg.ratio = ratio.value; saveCfg(); render(); };

    ui.q('[data-target]').onchange = (e) => { cfg.targetId = +e.target.value; cfg.targetCoord = ''; ui.q('[data-tcoord]').value = ''; saveCfg(); clearSent(); render(); };
    const tc = ui.q('[data-tcoord]');
    tc.value = cfg.targetCoord || '';
    tc.onchange = async () => {
      cfg.targetCoord = coordRe.test(tc.value) ? coordRe.exec(tc.value)[0] : '';
      tc.value = cfg.targetCoord;
      saveCfg(); clearSent();
      if (cfg.targetCoord) { try { await loadWorld(); } catch (e) { /* nic */ } }
      render();
    };

    // Enter = poslat další (na PC rychlé odklikávání)
    w.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); sendNext(); }
    });
  }

  function setStatus(t) { if (ui) ui.q('[data-st]').textContent = t; }

  async function reload() {
    if (busy) return;
    busy = true;
    ui.q('[data-load]').disabled = true;
    try {
      await loadVillages(setStatus);
      await srcGroups.load(villages, setStatus);
      if (srcGroups.groups().length) {   // skupiny pro rekrut, které už ve hře nejsou, zahodit
        const keep = recIds().filter(id => srcGroups.groups().some(g => g.id === id));
        if (keep.length !== recIds().length) { cfg.recGroups = keep; saveCfg(); }
      }
      if (cfg.targetCoord) { try { await loadWorld(); } catch (e) { /* nic */ } }
      clearSent();
      setStatus(`Načteno ${villages.length} vesnic.`);
      render();
    } catch (e) {
      setStatus('⚠️ ' + e.message);
    } finally {
      busy = false;
      ui.q('[data-load]').disabled = false;
    }
  }

  function render() {
    if (!ui) return;
    srcGroups.render(ui.q('[data-sgrow]'), render);
    renderRec();
    // výběr cíle
    const sel = ui.q('[data-target]');
    sel.innerHTML = '<option value="0">– vyber svoji vesnici –</option>' + villages
      .slice().sort((a, b) => a.name.localeCompare(b.name, 'cs'))
      .map(v => `<option value="${v.id}"${v.id === cfg.targetId && !cfg.targetCoord ? ' selected' : ''}>${esc(v.name)} (${v.x}|${v.y})</option>`).join('');

    const { target, rows, canLimit, lim } = computePlan();
    const tinfo = ui.q('[data-tinfo]');
    if (!target) tinfo.textContent = '';
    else if (target.unknown) tinfo.innerHTML = '<span class="warn">vesnice na těchto souřadnicích nenalezena</span>';
    else if (target.foreign) tinfo.textContent = `cizí vesnice: ${target.name}`;
    else tinfo.innerHTML = target.storage ? `sklad ${fmt(target.storage)} · teď ${RES.map(r => fmt(target[r])).join(' / ')}` : '';

    const sumEl = ui.q('[data-sum]');
    const list = ui.q('[data-list]');
    if (!villages.length) { sumEl.textContent = 'Klikni na „Načíst vesnice“.'; list.innerHTML = ''; updateNext(rows, target); return; }
    if (!target || target.unknown) { sumEl.innerHTML = '<b>Vyber cílovou vesnici</b> – ze seznamu nebo napiš souřadnice.'; list.innerHTML = ''; updateNext(rows, target); return; }

    const todo = rows.filter(r => r.total > 0 && !sent.has(r.v.id));
    const tot = { wood: 0, stone: 0, iron: 0 };
    let merch = 0;
    for (const r of todo) { for (const k of RES) tot[k] += r.send[k]; merch += r.merchants; }
    const coins = Math.floor(Math.min(...RES.map(k => (tot[k] + (target.foreign ? 0 : (target[k] || 0))) / COIN[k])));
    sumEl.innerHTML = `Pošle se z <b>${todo.length}</b> vesnic do <b>${esc(target.name)} (${target.x}|${target.y})</b>: ` +
      RES.map(k => `${RES_NAME[k]} <b>${fmt(tot[k])}</b>`).join(' · ') + ` · obchodníků ${fmt(merch)}` +
      (target.foreign ? '' : `<div class="o">Po doručení bude v cíli suroviny zhruba na <b>${coins}</b> ${coins === 1 ? 'minci' : coins >= 2 && coins <= 4 ? 'mince' : 'mincí'}.</div>`) +
      (cfg.noOverflow && target.foreign ? '<div class="o">U cizí vesnice neznám sklad – hlídání přeplnění nefunguje.</div>' : '') +
      (canLimit ? '<div class="o">Zásilky jsou omezené volným místem ve skladu cíle (suroviny, které už jsou na cestě, nevidím).</div>' : '') +
      limitHtml(lim);
    const rs = sumEl.querySelector('[data-resetspent]');
    if (rs) rs.onclick = () => { if (busy || sendingAll) return; resetSpent(); render(); };

    list.innerHTML = `<table><thead><tr><th></th><th>Vesnice</th><th>Vzdál.</th><th>Má (dř / hl / žel)</th><th>Obch.</th>
      <th>Pošle se</th><th></th></tr></thead><tbody>${rows.map((r, i) => {
        const st = sent.get(r.v.id);
        const cls = !r.on ? 'off' : st === 'ok' ? 'ok' : st && st.startsWith('err') ? 'err' : '';
        const was = st === 'ok' && sentAmt.get(r.v.id);
        const resHtml = o => RES.map(k => `<span class="ic" style="background:${k === 'wood' ? '#8b5a2b' : k === 'stone' ? '#c46a3a' : '#7a7f86'}"></span>${fmt(o[k])}`).join(' ');
        const what = was ? resHtml(was) + ' <span class="o">odesláno</span>'
          : r.total ? resHtml(r.send) + (r.limited ? ' <span class="o" title="Zkráceno limitem „Max. poslat“">✂</span>' : '')
          : `<span class="o">${esc(r.done ? (st && st.startsWith('err') ? st.slice(4) : '–') : (r.note || '–'))}</span>`;
        return `<tr class="${cls}" data-i="${i}">
          <td><input type="checkbox" data-src="${r.v.id}"${r.on ? ' checked' : ''}></td>
          <td data-l="Vesnice">${esc(r.v.name)} <span class="o">(${r.v.x}|${r.v.y})</span>${r.rec ? ' <span title="Ve vesnici zůstává rezerva na rekrut">🪖</span>' : ''}</td>
          <td class="n" data-l="Vzdálenost">${r.d.toFixed(1)}</td>
          <td class="n" data-l="Má">${fmt(r.v.wood)} / ${fmt(r.v.stone)} / ${fmt(r.v.iron)}</td>
          <td class="n" data-l="Obchodníci">${r.v.merchants ?? '?'}${r.v.merchantsAll ? '/' + r.v.merchantsAll : ''}</td>
          <td data-l="Pošle se">${what}</td>
          <td>${st === 'ok' ? '✅' : st && st.startsWith('err') ? `<span class="warn" title="${esc(st.slice(4))}">❌</span>` :
            r.total && r.on ? `<button type="button" class="btn" data-send="${r.v.id}">Poslat</button>` : ''}</td>
        </tr>`;
      }).join('')}</tbody></table>`;

    list.querySelectorAll('[data-src]').forEach(cb => {
      cb.onchange = () => {
        const s = new Set(cfg.off.map(Number));
        if (cb.checked) s.delete(+cb.dataset.src); else s.add(+cb.dataset.src);
        cfg.off = [...s]; saveCfg(); render();
      };
    });
    list.querySelectorAll('[data-send]').forEach(b => {
      b.onclick = () => { const r = rows.find(x => x.v.id === +b.dataset.send); if (r) doSend(r, target); };
    });
    updateNext(rows, target);
  }

  // řádek souhrnu k limitu „Max. poslat“
  function limitHtml(lim) {
    if (!lim || !lim.on) return '';
    const when = lim.spent && spent.at ? ` (naposledy ${new Date(spent.at).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })})` : '';
    const minRow = Math.max(100, Math.ceil(cfg.minSend / 100) * 100);
    let note = '';
    if (lim.left < minRow) note = '<div class="warn"><b>Limit je vyčerpaný – nic dalšího se nepošle.</b> Nové kolo: „↺ Počítat od nuly“ (samo se vynuluje hodinu po poslední zásilce).</div>';
    else if (lim.cut) note = `<div>Vesnice by mohly poslat <b>${fmt(lim.full)}</b>, kvůli limitu se pošle jen <b>${fmt(lim.planned)}</b> – ${cfg.maxMode === 'even' ? 'z každé vesnice stejně' : 'každá vesnice stejný díl toho, co může'}.</div>`;
    else note = `<div class="o">Vesnice teď víc než ${fmt(lim.full)} poslat nemůžou, limit se neuplatní.</div>`;
    return `<div style="margin-top:4px">✂ Limit <b>${fmt(lim.max)}</b> · už odesláno ${fmt(lim.spent)}${when} · zbývá <b>${fmt(lim.left)}</b>` +
      (lim.spent ? ' <button type="button" class="btn" data-resetspent>↺ Počítat od nuly</button>' : '') + '</div>' + note;
  }

  function nextRow(rows) {
    return rows.find(r => r.on && r.total > 0 && !sent.has(r.v.id));
  }

  function updateNext(rows, target) {
    const b = ui.q('[data-next]');
    const left = rows.filter(r => r.on && r.total > 0 && !sent.has(r.v.id)).length;
    const nx = target && !target.unknown ? nextRow(rows) : null;
    ui.w.querySelectorAll('tr.next').forEach(tr => tr.classList.remove('next'));
    if (nx) {
      const tr = ui.w.querySelector(`[data-src="${nx.v.id}"]`);
      if (tr) tr.closest('tr').classList.add('next');
    }
    b.disabled = !nx || busy || sendingAll;
    b.textContent = nx ? `▶ Poslat další (${left}) – ${nx.v.name}` : '▶ Poslat další';
    const a = ui.q('[data-sendall]');
    a.disabled = !sendingAll && !nx;
    a.textContent = sendingAll ? '⏹ Zastavit' : nx ? `⏩ Poslat vše (${left})` : '⏩ Poslat vše';
    a.style.background = sendingAll ? '#8b0000' : '';
    a.style.color = sendingAll ? '#fff' : '';
  }

  async function doSend(row, target) {
    if (busy || !target || !target.id) return { ok: false, msg: 'busy' };
    busy = true;
    ui.q('[data-next]').disabled = true;
    setStatus(`Posílám z ${row.v.name}…`);
    const res = await sendRow(row, target);
    sent.set(row.v.id, res.ok ? 'ok' : 'err:' + res.msg);
    if (res.ok) {
      sentAmt.set(row.v.id, { ...row.send });
      if (cfg.maxTotal > 0) addSpent(target, row.total);   // započítat do limitu „Max. poslat“
      // odečíst odeslané a obchodníky, ať se další výpočty hned upraví
      for (const k of RES) row.v[k] = Math.max(0, (row.v[k] || 0) - row.send[k]);
      row.v.merchants = Math.max(0, (row.v.merchants || 0) - row.merchants);
      if (!target.foreign) for (const k of RES) target[k] = (target[k] || 0) + row.send[k];
    }
    busy = false;
    setStatus((res.ok ? '✅ ' : '❌ ') + `${row.v.name}: ${res.msg}`);
    if (!sendingAll) gameMsg(`${row.v.name}: ${res.msg}`, !res.ok);
    render();
    return res;
  }

  // ⏩ Poslat vše: zásilky jedna po druhé s náhodnou pauzou; zastaví se při ochraně proti botům nebo 3 chybách po sobě
  let sendingAll = false;

  async function sendAll() {
    if (sendingAll) { sendingAll = false; setStatus('Zastavuji…'); return; }   // druhé kliknutí = stop
    const { target, rows } = computePlan();
    if (!target || target.unknown || !target.id) return;
    const todo = rows.filter(r => r.on && r.total > 0 && !sent.has(r.v.id));
    if (!todo.length) return;
    const pMin = Math.min(cfg.pauseMin, cfg.pauseMax), pMax = Math.max(cfg.pauseMin, cfg.pauseMax);
    sendingAll = true;
    render();
    let fails = 0, done = 0, bad = 0;
    while (sendingAll) {
      const plan = computePlan();
      const nx = nextRow(plan.rows);
      if (!nx) break;
      setStatus(`⏩ Posílám ${done + bad + 1}/${todo.length}: ${nx.v.name}…`);
      const res = await doSend(nx, plan.target);
      if (res.ok) { done++; fails = 0; }
      else {
        bad++; fails++;
        if (/bot|ochran|captcha/i.test(res.msg)) { setStatus('⚠️ Ochrana proti botům – zastaveno. Vyřeš ji ve hře.'); break; }
        if (fails >= 3) { setStatus('⚠️ 3 chyby po sobě – zastaveno: ' + res.msg); break; }
      }
      // náhodná pauza před další zásilkou (s odpočtem); poslední zásilka už nečeká
      if (sendingAll && nextRow(computePlan().rows)) {
        const end = Date.now() + (pMin + Math.random() * (pMax - pMin)) * 1000;
        while (sendingAll && Date.now() < end) {
          setStatus(`⏩ Odesláno ${done}/${todo.length}${bad ? ` (chyb ${bad})` : ''} · další za ${Math.ceil((end - Date.now()) / 1000)} s…`);
          await sleep(Math.min(500, Math.max(0, end - Date.now())));
        }
      }
    }
    const stopped = !sendingAll;
    sendingAll = false;
    const msg = `${stopped ? 'Zastaveno' : 'Hotovo'} – odesláno z ${done} vesnic` + (bad ? `, ${bad} se nepovedlo` : '') + '.';
    if (!/⚠️/.test(ui.q('[data-st]').textContent)) setStatus((bad ? '⚠️ ' : '✅ ') + msg);
    gameMsg(msg, bad > 0);
    render();
  }

  function sendNext() {
    const { target, rows } = computePlan();
    const nx = target ? nextRow(rows) : null;
    if (nx) doSend(nx, target);
  }

  function open() {
    if (!ui) build();
    ui.w.style.display = 'flex';
    if (!villages.length) reload(); else render();
  }

  // ================= START =================
  // z rychlé volby: okno se otevře hned
  window.__dkSuroviny = { open };
  // v Tampermonkey: tlačítko vlevo dole, okno se otevře až po kliknutí
  function injectButton() {
    if (document.getElementById('dks-btn') || !document.body) return;
    const btn = document.createElement('button');
    btn.id = 'dks-btn';
    btn.type = 'button';
    btn.textContent = '💰 Suroviny';
    btn.style.cssText = 'position:fixed;left:10px;bottom:10px;z-index:99998;padding:8px 12px;font:bold 14px Verdana,Arial;background:#c1a264;' +
      'border:1px solid #7d510f;border-radius:6px;color:#3b2504;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.35)';
    btn.onclick = open;
    document.body.appendChild(btn);
  }
  if (!FROM_TM) open();   // z rychlé volby: rovnou otevřít okno
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectButton);
  else injectButton();
})();
