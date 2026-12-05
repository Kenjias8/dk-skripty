// ==UserScript==
// @name         DK – Suroviny do malých vesnic
// @namespace    kenji.dk
// @version      1.2
// @description  Pošle suroviny z velkých vesnic do malých (pod 3 000 bodů), aby se rychle vystavěly. Naplní jim sklad na zvolené %, bere z nejbližších vesnic, hlídá obchodníky, rezervu ve velkých vesnicích a suroviny, které už jsou na cestě. Každé kliknutí = jedna zásilka. Funguje i v prohlížeči na telefonu.
// @match        https://*.divokekmeny.cz/game.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==
//
// Jeden soubor pro obojí:
//  • z rychlé volby (i na telefonu) – okno se rovnou otevře:
//      javascript:$.getScript('https://kenjias8.github.io/dk-skripty/zasoby.js');void(0);
//  • v Tampermonkey – přidá tlačítko „🏗️ Malé vesnice“ vlevo dole.

(function () {
  'use strict';

  const FROM_TM = typeof GM_info !== 'undefined';   // spuštěno z Tampermonkey (jinak z rychlé volby)
  const gd = window.game_data;
  if (!gd || !gd.player) { if (!FROM_TM) alert('Spusť to ve hře (Divoké kmeny).'); return; }
  if (window.__dkVystavba && window.__dkVystavba.open) { window.__dkVystavba.open(); return; }

  // ================= NASTAVENÍ =================
  const VERSION = '1.2';
  const LS_KEY = 'dkVystavba_' + gd.world;
  const WAY_KEY = 'dkVystavba_way_' + gd.world;      // zásilky poslané skriptem, které jsou ještě na cestě
  const SPEED_KEY = 'dkVystavba_speed_' + gd.world;
  const DEFAULTS = {
    limit: 3000,      // malá vesnice = pod tolik bodů (dostává suroviny)
    srcMin: 3000,     // posílají vesnice od tolika bodů
    fill: 90,         // naplnit sklad malé vesnice na tolik %
    reserve: 5000,    // kolik každé suroviny nechat ve velké vesnici
    cap: 1000,        // nosnost jednoho obchodníka
    minSend: 1000,    // menší zásilky neposílat
    order: 'small',   // small = nejmenší vesnice první · near = nejbližší zásilky první
    off: [],          // malé vesnice, které nic nedostanou (id)
    srcOff: [],       // velké vesnice, které neposílají (id)
    srcGroups: [],    // zaškrtnuté skupiny ze hry (odkud se posílá)
    srcGroupsMode: 'only',   // only = posílají jen zaškrtnuté skupiny · except = zaškrtnuté neposílají
  };
  const RES = ['wood', 'stone', 'iron'];
  const RES_NAME = { wood: 'Dřevo', stone: 'Hlína', iron: 'Železo' };
  const RES_COLOR = { wood: '#8b5a2b', stone: '#c46a3a', iron: '#7a7f86' };
  const REQ_DELAY_MS = 250;
  const MERCHANT_MIN_PER_FIELD = 6;   // obchodník: 6 min/pole při rychlosti světa 1

  // ================= POMOCNÉ =================
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Math.round(n || 0).toLocaleString('cs-CZ');
  const pct = (a, b) => (b > 0 ? Math.round(a / b * 100) : 0);
  const num = t => { const n = parseInt(String(t || '').replace(/[^\d]/g, ''), 10); return isNaN(n) ? 0 : n; };
  const coordRe = /(\d{1,3})\|(\d{1,3})/;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const pad = n => String(n).padStart(2, '0');
  const hm = (min) => { const m = Math.round(min); return `${Math.floor(m / 60)}:${pad(m % 60)}`; };
  const BOT_SEL = '#bot_check, .bot-protection-row, #botprotection_quest, #popup_box_bot_protection';
  const Z = () => ({ wood: 0, stone: 0, iron: 0 });

  function loadJSON(key, def) { try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? def : v; } catch (e) { return def; } }
  const saveJSON = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* nic */ } };
  const cfg = Object.assign({}, DEFAULTS, loadJSON(LS_KEY, {}));
  for (const k of ['off', 'srcOff']) if (!Array.isArray(cfg[k])) cfg[k] = [];
  const saveCfg = () => saveJSON(LS_KEY, cfg);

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
    console.log('[DK Výstavba] ' + text);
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
    const ptsIdx = head.findIndex(th => /^\s*(body|points)\s*$/i.test(th.textContent));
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
      if (merchants == null) {
        for (const c of row.cells) {
          const mm = /^(\d+)\/(\d+)$/.exec(c.textContent.replace(/[\s.]/g, ''));
          if (mm && +mm[2] <= 300) { merchants = +mm[1]; merchantsAll = +mm[2]; break; }
        }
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

  // moje vesnice a jejich body z mapy světa (body se tam obnovují zhruba po hodině)
  async function loadWorldList() {
    const r = await fetch('/map/village.txt', { credentials: 'include' });
    const txt = await r.text();
    const out = [];
    for (const line of txt.split('\n')) {
      const p = line.split(',');
      if (p.length < 6 || +p[4] !== +gd.player.id) continue;
      let name = p[1];
      try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { /* nic */ }
      out.push({ id: +p[0], name, x: +p[2], y: +p[3], points: +p[5] || 0 });
    }
    return out;
  }

  // rychlost světa (kvůli době cesty obchodníků)
  let worldSpeed = loadJSON(SPEED_KEY, null);
  async function loadWorldSpeed() {
    if (worldSpeed) return worldSpeed;
    try {
      const r = await fetch('/interface.php?func=get_config', { credentials: 'include' });
      const xml = new DOMParser().parseFromString(await r.text(), 'text/xml');
      const s = parseFloat((xml.querySelector('config > speed') || xml.querySelector('speed') || {}).textContent);
      if (s > 0) { worldSpeed = s; saveJSON(SPEED_KEY, s); }
    } catch (e) { /* zůstane 1 */ }
    return worldSpeed || 1;
  }
  const travelMin = (d) => d * MERCHANT_MIN_PER_FIELD / (worldSpeed || 1);

  let villages = [];
  let loadedAt = 0;
  let pointsFromMap = false;

  async function loadVillages(onProgress) {
    onProgress && onProgress('Načítám přehled produkce…');
    let list = null;
    try { const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'prod', page: -1 }); list = parseProduction(doc); }
    catch (e) { if (/botům/.test(e.message)) throw e; }
    let world = [];
    try { world = await loadWorldList(); } catch (e) { /* body pak z přehledu */ }
    await loadWorldSpeed();
    // kontrola proti datům hry u aktuální vesnice – jiný formát přehledu (aplikace) se tím pozná
    const cur = list && list.find(v => v.id === +gd.village.id);
    const gv = gd.village || {};
    const broken = !list || list.every(v => !v.wood && !v.stone && !v.iron) || list.some(v => !v.storage || v.merchants == null) ||
      (cur && RES.some(r => gv[r] > 1000 && Math.abs((cur[r] || 0) - gv[r]) > Math.max(2000, gv[r] * 0.2)));
    if (broken) list = await loadViaMarket(list || world, onProgress);
    // body: z přehledu / dat hry, jinak z mapy světa
    const wp = new Map(world.map(v => [v.id, v.points]));
    pointsFromMap = false;
    for (const v of list) if (v.points == null) { v.points = wp.has(v.id) ? wp.get(v.id) : null; if (v.points != null) pointsFromMap = true; }
    villages = list.filter(v => !v.err);
    loadedAt = Date.now();
    // zásilky, které dorazily před tímhle načtením, už jsou v surovinách vesnic – zapomenout
    saveJSON(WAY_KEY, loadJSON(WAY_KEY, []).filter(w => w.arr > loadedAt));
    return villages;
  }

  // suroviny na cestě do vesnice (poslané tímhle skriptem a ještě nezapočtené v načtených datech)
  function incomingMap() {
    const m = new Map();
    for (const w of loadJSON(WAY_KEY, [])) {
      if (w.arr <= loadedAt) continue;
      const x = m.get(w.to) || Z();
      for (const r of RES) x[r] += w[r] || 0;
      m.set(w.to, x);
    }
    return m;
  }

  // ================= VÝPOČET =================
  // Malá vesnice (pod limit bodů) má dostat tolik, aby měla sklad plný na „fill“ % (s tím, co už je na cestě).
  // Bere se z nejbližších velkých vesnic: jen co mají nad rezervu a kolik unesou volní obchodníci.
  function computePlan() {
    const off = new Set(cfg.off.map(Number)), srcOff = new Set(cfg.srcOff.map(Number));
    const known = villages.filter(v => v.storage > 0 && v.points != null);
    const small = known.filter(v => v.points < cfg.limit);
    const targets = small.filter(v => !off.has(v.id));
    const big = known.filter(v => v.points >= cfg.srcMin && v.points >= cfg.limit);
    const sources = big.filter(v => !srcOff.has(v.id) && srcGroups.allowed(v.id));
    const inc = incomingMap();
    const need = new Map(), avail = new Map(), capLeft = new Map();
    for (const t of targets) {
      const n = Z(), i = inc.get(t.id) || Z();
      for (const r of RES) n[r] = Math.max(0, Math.floor(t.storage * cfg.fill / 100) - (t[r] || 0) - i[r]);
      need.set(t, n);
    }
    for (const s of sources) {
      const a = Z();
      for (const r of RES) a[r] = Math.max(0, (s[r] || 0) - cfg.reserve);
      avail.set(s, a);
      capLeft.set(s, (s.merchants || 0) * cfg.cap);
    }
    const ships = new Map();
    const tryPair = (s, t, d) => {
      const cap = capLeft.get(s);
      if (cap < Math.max(100, cfg.minSend)) return;
      const n = need.get(t), a = avail.get(s);
      const want = Z();
      let total = 0;
      for (const r of RES) { want[r] = Math.min(n[r], a[r]); total += want[r]; }
      if (total <= 0) return;
      const k = total > cap ? cap / total : 1;   // málo obchodníků -> všechny suroviny poměrně zkrátit
      const send = Z();
      let sum = 0;
      for (const r of RES) { send[r] = Math.floor(want[r] * k / 100) * 100; sum += send[r]; }
      if (sum < Math.max(100, cfg.minSend)) return;
      for (const r of RES) { n[r] -= send[r]; a[r] -= send[r]; }
      capLeft.set(s, cap - sum);
      const key = s.id + '>' + t.id;
      ships.set(key, { v: s, to: t, d, send, total: sum, merchants: Math.ceil(sum / cfg.cap), travel: travelMin(d), key });
    };
    if (cfg.order === 'near') {
      // nejbližší dvojice první
      const pairs = [];
      for (const t of targets) for (const s of sources) pairs.push({ s, t, d: dist(s, t) });
      pairs.sort((a, b) => a.d - b.d);
      for (const p of pairs) tryPair(p.s, p.t, p.d);
    } else {
      // nejmenší vesnice první – každá si bere z nejbližších velkých
      for (const t of targets.slice().sort((a, b) => a.points - b.points)) {
        const near = sources.map(s => ({ s, d: dist(s, t) })).sort((a, b) => a.d - b.d);
        for (const { s, d } of near) {
          if (!RES.some(r => need.get(t)[r] >= 100)) break;
          tryPair(s, t, d);
        }
      }
    }
    const list = [...ships.values()];
    list.sort(cfg.order === 'near' ? (a, b) => a.d - b.d : (a, b) => (a.to.points - b.to.points) || (a.d - b.d));
    // stav malých vesnic po doručení
    const after = new Map();
    for (const t of small) { const i = inc.get(t.id) || Z(); after.set(t, { wood: (t.wood || 0) + i.wood, stone: (t.stone || 0) + i.stone, iron: (t.iron || 0) + i.iron }); }
    const gives = new Map();
    for (const sh of list) {
      const a = after.get(sh.to);
      for (const r of RES) a[r] += sh.send[r];
      const g = gives.get(sh.v) || Z();
      for (const r of RES) g[r] += sh.send[r];
      gives.set(sh.v, g);
    }
    const left = Z();   // co malým vesnicím ještě chybí (není odkud vzít / chybí obchodníci)
    for (const n of need.values()) for (const r of RES) left[r] += n[r];
    return { ships: list, small, targets, big, sources, inc, after, gives, left, unknown: villages.length - known.length };
  }

  // ================= ODESLÁNÍ =================
  const sent = new Map();   // key "odkud>kam" -> 'ok' | 'err:…'
  let plan = { ships: [], small: [], targets: [], big: [], sources: [], inc: new Map(), after: new Map(), gives: new Map(), left: Z(), unknown: 0 };

  // jedna zásilka = jeden požadavek, stejný jako tlačítko „Poslat suroviny“ na mapě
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

  // ================= UI =================
  let ui = null, busy = false;

  function injectStyles() {
    const st = document.createElement('style');
    st.textContent = `
      #dkv{position:fixed;inset:4vh 3vw;z-index:100001;background:#f4e4bc;border:2px solid #7d510f;border-radius:8px;display:none;flex-direction:column;
        font:13px Verdana,Arial,sans-serif;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #dkv .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#c1a264;border-bottom:1px solid #7d510f;border-radius:6px 6px 0 0}
      #dkv .hd b{flex:1;font-size:15px}
      #dkv .bd{flex:1;overflow:auto;padding:8px 10px}
      #dkv .row2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
      #dkv input[type=number],#dkv select{font-size:14px;padding:3px}
      #dkv .btn{font-size:13px;padding:5px 10px}
      #dkv .big{font-size:16px !important;padding:10px 18px !important;font-weight:bold}
      #dkv .opts{display:flex;flex-wrap:wrap;gap:6px 14px;padding:4px 0}
      #dkv .sum{background:#fff8e6;border:1px solid #c1a264;border-radius:4px;padding:6px 8px;margin-bottom:8px}
      #dkv .o{color:#6b5a3a;font-size:11px}
      #dkv .warn{color:#b00000}
      #dkv details{margin-bottom:8px}
      #dkv summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dkv table{width:100%;border-collapse:collapse}
      #dkv th{background:#c1a264;padding:4px;text-align:left;white-space:nowrap}
      #dkv td{padding:4px;border-bottom:1px solid #e3d3a6;white-space:nowrap}
      #dkv td.n{text-align:right}
      #dkv tr.off td{opacity:.45}
      #dkv tr.ok td{background:#d8f0c8}
      #dkv tr.err td{background:#f6d0c8}
      #dkv tr.next td{outline:2px solid #2e7d32;outline-offset:-2px}
      #dkv .bar{display:inline-block;width:50px;height:8px;background:#e3d3a6;border-radius:2px;vertical-align:middle;overflow:hidden;margin-right:3px}
      #dkv .bar i{display:block;height:100%}
      #dkv .ic{display:inline-block;width:12px;height:12px;vertical-align:middle;margin:0 2px 0 4px;border-radius:2px}
      #dkv .ft{padding:8px 10px;border-top:1px solid #7d510f;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#ead6a6;border-radius:0 0 6px 6px}
      #dkv .ft .st{flex:1;min-width:160px}
      #dkv .optbox{margin-bottom:8px;background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:2px 8px}
      #dkv .optbox > summary{cursor:pointer;font-weight:bold;padding:4px 0}
      @media (max-width:700px){
        #dkv{inset:0;border-radius:0;font-size:12px}
        /* tlačítka hned pod nadpisem – dole je překrývá lišta aplikace */
        #dkv .hd{order:-2;padding:6px 8px}
        #dkv .ft{order:-1;border-top:none;border-bottom:1px solid #7d510f;border-radius:0;padding:6px 8px;gap:6px}
        #dkv .ft .st{flex-basis:100%;order:3;font-size:11px;min-width:0}
        #dkv .big{flex:1 1 0;width:auto;font-size:14px !important;padding:8px 6px !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #dkv .bd{padding:6px 8px 120px}
        #dkv .btn{font-size:12px;padding:4px 8px}
        #dkv table,#dkv thead,#dkv tbody,#dkv tr{display:block;width:auto}
        #dkv thead{display:none}
        #dkv tr{border:1px solid #e3d3a6;border-radius:6px;margin-bottom:4px;padding:3px 6px;background:#fff8e6}
        #dkv td{display:inline-block;border:none;padding:1px 8px 1px 0;white-space:nowrap;vertical-align:middle}
        #dkv td.n{text-align:left}
        #dkv td[data-l]::before{content:attr(data-l) ': ';color:#6b5a3a;font-size:10px}
      }`;
    document.head.appendChild(st);
  }

  function build() {
    injectStyles();
    const w = document.createElement('div');
    w.id = 'dkv';
    w.innerHTML = `
      <div class="hd"><b>🏗️ Suroviny do malých vesnic</b><span class="o">v${VERSION}</span><button type="button" class="btn" data-close>✖</button></div>
      <div class="bd">
        <details class="optbox" data-setbox><summary>⚙️ Nastavení</summary>
          <div class="opts">
            <label>Malá vesnice = pod <input type="number" data-limit min="100" step="500" style="width:80px"> bodů</label>
            <label>Posílají vesnice od <input type="number" data-srcmin min="0" step="500" style="width:80px"> bodů</label>
            <label>Naplnit sklad na <input type="number" data-fill min="10" max="100" step="5" style="width:56px"> %</label>
          </div>
          <div class="opts">
            <label>Ve velké vesnici nechat aspoň <input type="number" data-reserve min="0" step="1000" style="width:80px"> každé suroviny</label>
            <label>Min. zásilka <input type="number" data-min min="100" step="500" style="width:70px"></label>
            <label>Nosnost obchodníka <input type="number" data-cap min="100" step="100" style="width:70px"></label>
            <label>Pořadí <select data-order><option value="small">nejmenší vesnice první</option><option value="near">nejbližší zásilky první</option></select></label>
          </div>
        </details>
        <div class="row2">
          <button type="button" class="btn" data-load>🔄 Načíst vesnice</button>
          <button type="button" class="btn" data-forget title="Zapomene zásilky, které skript počítá jako „na cestě“">🗑 Zapomenout „na cestě“</button>
        </div>
<div data-sgrow style="display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;margin-bottom:8px"></div>
        <div class="sum" data-sum>Klikni na „Načíst vesnice“.</div>
        <details data-tbox open><summary>🏠 Malé vesnice (<span data-tcnt>0</span>) – zaškrtni, které mají dostat suroviny</summary>
          <div class="row2" style="margin-top:4px"><button type="button" class="btn" data-tall>✔ všechny</button><button type="button" class="btn" data-tnone>✖ žádná</button></div>
          <div data-tlist></div></details>
        <details data-sbox><summary>🏰 Velké vesnice (<span data-scnt>0</span>) – zaškrtni, které posílají</summary>
          <div class="row2" style="margin-top:4px"><button type="button" class="btn" data-sall>✔ všechny</button><button type="button" class="btn" data-snone>✖ žádná</button></div>
          <div data-vlist></div></details>
        <div data-slist></div>
      </div>
      <div class="ft">
        <span class="st" data-st></span>
        <button type="button" class="btn big" data-next>▶ Poslat další</button>
      </div>`;
    document.body.appendChild(w);
    ui = { w, q: s => w.querySelector(s) };
    if (!localStorage.getItem(LS_KEY)) ui.q('[data-setbox]').open = true;

    ui.q('[data-close]').onclick = () => { w.style.display = 'none'; };
    ui.q('[data-load]').onclick = () => reload();
    ui.q('[data-next]').onclick = () => sendNext();
    ui.q('[data-forget]').onclick = () => { const n = loadJSON(WAY_KEY, []).length; saveJSON(WAY_KEY, []); setStatus(`Zapomenuto ${n} zásilek na cestě.`); replan(); };
    ui.q('[data-tall]').onclick = () => { cfg.off = []; saveCfg(); replan(); };
    ui.q('[data-tnone]').onclick = () => { cfg.off = plan.small.map(v => v.id); saveCfg(); replan(); };
    ui.q('[data-sall]').onclick = () => { cfg.srcOff = []; saveCfg(); replan(); };
    ui.q('[data-snone]').onclick = () => { cfg.srcOff = plan.big.map(v => v.id); saveCfg(); replan(); };
    const bindNum = (sel, key, min, max) => {
      const el = ui.q(sel);
      el.value = cfg[key];
      el.onchange = () => { cfg[key] = Math.min(max == null ? Infinity : max, Math.max(min, Math.round(Number(el.value) || 0))); el.value = cfg[key]; saveCfg(); replan(); };
    };
    bindNum('[data-limit]', 'limit', 100);
    bindNum('[data-srcmin]', 'srcMin', 0);
    bindNum('[data-fill]', 'fill', 10, 100);
    bindNum('[data-reserve]', 'reserve', 0);
    bindNum('[data-min]', 'minSend', 100);
    bindNum('[data-cap]', 'cap', 100);
    const od = ui.q('[data-order]');
    od.value = cfg.order === 'near' ? 'near' : 'small';
    od.onchange = () => { cfg.order = od.value; saveCfg(); replan(); };
    // Enter = poslat další (na PC rychlé odklikávání)
    w.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) { e.preventDefault(); sendNext(); }
    });
  }

  const setStatus = t => { if (ui) ui.q('[data-st]').textContent = t; };

  async function reload() {
    if (busy) return;
    busy = true;
    ui.q('[data-load]').disabled = true;
    try {
      await loadVillages(setStatus);
      await srcGroups.load(villages, setStatus);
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

  // přepočet (po změně nastavení / výběru). Odeslané zásilky jsou už odečtené ve velké vesnici a vedené jako „na cestě“.
  function replan() {
    sent.clear();
    plan = computePlan();
    render();
  }

  const bar = (p, r) => `<span class="bar"><i style="width:${Math.min(100, p)}%;background:${RES_COLOR[r]}"></i></span>`;
  const resHtml = (o) => RES.filter(r => o[r]).map(r => `<span class="ic" style="background:${RES_COLOR[r]}"></span>${fmt(o[r])}`).join(' ') || '–';

  function render() {
    if (!ui) return;
    srcGroups.render(ui.q('[data-sgrow]'), replan);
    const sumEl = ui.q('[data-sum]');
    const tlist = ui.q('[data-tlist]'), vlist = ui.q('[data-vlist]'), slist = ui.q('[data-slist]');
    if (!villages.length) { sumEl.textContent = 'Klikni na „Načíst vesnice“.'; tlist.innerHTML = ''; vlist.innerHTML = ''; slist.innerHTML = ''; updateButtons(); return; }

    const off = new Set(cfg.off.map(Number)), srcOff = new Set(cfg.srcOff.map(Number));
    const todo = plan.ships.filter(s => !sent.has(s.key));
    const tot = Z();
    for (const s of todo) for (const r of RES) tot[r] += s.send[r];
    const incN = [...plan.inc.values()].reduce((a, x) => a + x.wood + x.stone + x.iron, 0);
    const leftSum = plan.left.wood + plan.left.stone + plan.left.iron;
    ui.q('[data-tcnt]').textContent = plan.small.length;
    ui.q('[data-scnt]').textContent = plan.big.length;
    sumEl.innerHTML = !plan.small.length
      ? `Žádná tvoje vesnice nemá méně než <b>${fmt(cfg.limit)}</b> bodů.`
      : `<b>${plan.targets.length}</b> malých vesnic (pod ${fmt(cfg.limit)} bodů) · cíl: sklad na <b>${cfg.fill} %</b><br>` +
        (todo.length
          ? `Zbývá <b>${todo.length}</b> zásilek: ${RES.map(r => `${RES_NAME[r]} ${fmt(tot[r])}`).join(' · ')}`
          : (plan.ships.length ? '✅ Všechno odesláno.' : (leftSum >= 100 ? '⚠️ Není odkud poslat – velké vesnice nemají suroviny nad rezervu nebo volné obchodníky.' : '✅ Malé vesnice mají dost – není co posílat.'))) +
        (leftSum >= 100 && plan.ships.length ? `<div class="o">Ještě by chybělo: ${RES.filter(r => plan.left[r] >= 100).map(r => `${RES_NAME[r]} ${fmt(plan.left[r])}`).join(' · ')} – velké vesnice víc nemají (rezerva ${fmt(cfg.reserve)}) nebo nemají volné obchodníky.</div>` : '') +
        (incN ? `<div class="o">🚚 Na cestě z dřívějška: ${fmt(incN)} surovin – počítá se s nimi, nepošle se dvakrát.</div>` : '') +
        (srcGroups.active ? `<div class="o">Podle zaškrtnutých skupin smí posílat ${plan.sources.length} z ${plan.big.filter(v => !srcOff.has(v.id)).length} velkých vesnic.</div>` : '') +
        (plan.unknown ? `<div class="o warn">U ${plan.unknown} vesnic chybí body nebo sklad – vynechány.</div>` : '') +
        (pointsFromMap ? `<div class="o">Body vesnic jsou z mapy světa (obnovují se asi po hodině).</div>` : '') +
        `<div class="o">Nikdy se nepošle víc, než se vejde do skladu. Suroviny poslané ručně mimo skript nevidí – po doručení klikni znovu na „Načíst“.</div>`;

    // malé vesnice
    tlist.innerHTML = plan.small.length ? `<table><thead><tr><th></th><th>Vesnice</th><th>Body</th><th>Sklad</th>${RES.map(r => `<th>${RES_NAME[r]} teď → potom</th>`).join('')}</tr></thead><tbody>${
      plan.small.slice().sort((a, b) => a.points - b.points).map(v => {
        const inn = !off.has(v.id);
        const af = plan.after.get(v);
        return `<tr class="${inn ? '' : 'off'}"><td><input type="checkbox" data-tid="${v.id}"${inn ? ' checked' : ''}></td>
          <td data-l="Vesnice">${esc(v.name)} <span class="o">(${v.x}|${v.y})</span></td>
          <td class="n" data-l="Body">${fmt(v.points)}</td>
          <td class="n" data-l="Sklad">${fmt(v.storage)}</td>
          ${RES.map(r => `<td data-l="${RES_NAME[r]}">${bar(pct(v[r], v.storage), r)}${pct(v[r], v.storage)} %` +
            (af && pct(af[r], v.storage) !== pct(v[r], v.storage) ? ` → <b>${pct(af[r], v.storage)} %</b>` : '') + '</td>').join('')}</tr>`;
      }).join('')}</tbody></table>` : '';
    tlist.querySelectorAll('[data-tid]').forEach(cb => {
      cb.onchange = () => { const s = new Set(cfg.off.map(Number)); if (cb.checked) s.delete(+cb.dataset.tid); else s.add(+cb.dataset.tid); cfg.off = [...s]; saveCfg(); replan(); };
    });

    // velké vesnice
    vlist.innerHTML = plan.big.length ? `<table><thead><tr><th></th><th>Vesnice</th><th>Body</th>${RES.map(r => `<th>${RES_NAME[r]}</th>`).join('')}<th>Obch.</th><th>Pošle</th></tr></thead><tbody>${
      plan.big.slice().sort((a, b) => a.name.localeCompare(b.name, 'cs')).map(v => {
        const inn = !srcOff.has(v.id);
        const g = plan.gives.get(v);
        const grp = inn && srcGroups.blocked(v.id);   // vesnice není ve skupinách, ze kterých se posílá
        return `<tr class="${inn && !grp ? '' : 'off'}"><td><input type="checkbox" data-sid="${v.id}"${inn ? ' checked' : ''}></td>
          <td data-l="Vesnice">${esc(v.name)} <span class="o">(${v.x}|${v.y})</span></td>
          <td class="n" data-l="Body">${fmt(v.points)}</td>
          ${RES.map(r => `<td class="n" data-l="${RES_NAME[r]}">${fmt(v[r])}</td>`).join('')}
          <td class="n" data-l="Obchodníci">${v.merchants ?? '?'}${v.merchantsAll ? '/' + v.merchantsAll : ''}</td>
          <td data-l="Pošle">${g ? resHtml(g) : grp ? 'mimo skupiny, ze kterých se posílá' : '–'}</td></tr>`;
      }).join('')}</tbody></table>` : '<div class="o">Žádná vesnice nad limit bodů.</div>';
    vlist.querySelectorAll('[data-sid]').forEach(cb => {
      cb.onchange = () => { const s = new Set(cfg.srcOff.map(Number)); if (cb.checked) s.delete(+cb.dataset.sid); else s.add(+cb.dataset.sid); cfg.srcOff = [...s]; saveCfg(); replan(); };
    });

    // zásilky
    slist.innerHTML = plan.ships.length ? `<table><thead><tr><th>Z vesnice</th><th>Do malé vesnice</th><th>Vzdál.</th><th>Cesta</th><th>Pošle se</th><th>Obch.</th><th></th></tr></thead><tbody>${
      plan.ships.map(s => {
        const st = sent.get(s.key);
        const cls = st === 'ok' ? 'ok' : st && st.startsWith('err') ? 'err' : '';
        return `<tr class="${cls}" data-key="${s.key}">
          <td data-l="Z">${esc(s.v.name)} <span class="o">(${s.v.x}|${s.v.y})</span></td>
          <td data-l="Do">${esc(s.to.name)} <span class="o">(${s.to.x}|${s.to.y}) · ${fmt(s.to.points)} b.</span></td>
          <td class="n" data-l="Vzdálenost">${s.d.toFixed(1)}</td>
          <td class="n" data-l="Cesta">${hm(s.travel)}</td>
          <td data-l="Pošle se">${resHtml(s.send)}</td>
          <td class="n" data-l="Obchodníci">${s.merchants}</td>
          <td>${st === 'ok' ? '✅' : (st ? `<span class="warn" title="${esc(st.slice(4))}">❌ ${esc(st.slice(4, 60))}</span> ` : '') + `<button type="button" class="btn" data-send="${s.key}">Poslat</button>`}</td></tr>`;
      }).join('')}</tbody></table>` : '';
    slist.querySelectorAll('[data-send]').forEach(b => {
      b.onclick = () => { const s = plan.ships.find(x => x.key === b.dataset.send); if (s) doSend(s); };
    });
    updateButtons();
  }

  const nextShip = () => plan.ships.find(s => !sent.has(s.key));

  function updateButtons() {
    if (!ui) return;
    const left = plan.ships.filter(s => !sent.has(s.key)).length;
    const nx = nextShip();
    ui.w.querySelectorAll('tr.next').forEach(tr => tr.classList.remove('next'));
    if (nx) { const tr = ui.w.querySelector(`tr[data-key="${nx.key}"]`); if (tr) tr.classList.add('next'); }
    const b = ui.q('[data-next]');
    b.disabled = !nx || busy;
    b.textContent = nx ? `▶ Poslat další (${left}) – ${nx.v.name} → ${nx.to.name}` : '▶ Poslat další';
  }

  async function doSend(s) {
    if (busy) return;
    busy = true;
    updateButtons();
    setStatus(`Posílám ${s.v.name} → ${s.to.name}…`);
    const res = await sendShip(s);
    sent.set(s.key, res.ok ? 'ok' : 'err:' + res.msg);
    if (res.ok) {
      // odečíst ze zdroje; do cíle se vede jako „na cestě“, dokud nedorazí (pak je to v načtených datech)
      for (const r of RES) s.v[r] = Math.max(0, (s.v[r] || 0) - s.send[r]);
      s.v.merchants = Math.max(0, (s.v.merchants || 0) - s.merchants);
      const way = loadJSON(WAY_KEY, []);
      way.push({ to: s.to.id, wood: s.send.wood, stone: s.send.stone, iron: s.send.iron, arr: Date.now() + s.travel * 60000 });
      saveJSON(WAY_KEY, way);
    }
    busy = false;
    setStatus((res.ok ? '✅ ' : '❌ ') + `${s.v.name} → ${s.to.name}: ${res.msg}`);
    gameMsg(`${s.v.name} → ${s.to.name}: ${res.msg}`, !res.ok);
    render();
  }

  function sendNext() { if (busy) return; const nx = nextShip(); if (nx) doSend(nx); }

  function open() {
    if (!ui) build();
    ui.w.style.display = 'flex';
    if (!villages.length) reload(); else render();
  }

  // ================= START =================
  window.__dkVystavba = { open, _test: { computePlan, cfg, get villages() { return villages; }, set villages(v) { villages = v; }, get plan() { return plan; } } };
  function injectButton() {
    if (document.getElementById('dkv-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'dkv-btn';
    btn.type = 'button';
    btn.textContent = '🏗️ Malé vesnice';
    btn.style.cssText = 'position:fixed;left:10px;bottom:94px;z-index:99998;padding:8px 12px;font:bold 14px Verdana,Arial;background:#c1a264;' +
      'border:1px solid #7d510f;border-radius:6px;color:#3b2504;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.35)';
    btn.onclick = open;
    document.body.appendChild(btn);
  }
  if (!FROM_TM) open();   // z rychlé volby: rovnou otevřít okno
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectButton);
  else injectButton();
})();
