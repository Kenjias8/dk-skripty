// DK – Plné sklady (verze pro RYCHLOU VOLBU / mobilní aplikaci)
// Najde vesnice, kterým přetéká sklad, a rozešle z nich suroviny tam, kde je místo.
// Spuštění z rychlé volby:
//   javascript:$.getScript('https://kenjias8.github.io/dk-skripty/plne_sklady.js');void(0);

(function () {
  'use strict';

  const gd = window.game_data;
  if (!gd || !gd.player) { alert('Spusť to ve hře (Divoké kmeny).'); return; }
  if (window.__dkPlne && window.__dkPlne.open) { window.__dkPlne.open(); return; }

  // ================= NASTAVENÍ =================
  const LS_KEY = 'dkPlneSklady_' + gd.world;
  const DEFAULTS = {
    off: [],          // vesnice, které se neúčastní (neposílají ani nedostávají), id
    trigger: 90,      // sklad se bere jako plný, když je některé suroviny aspoň tolik % skladu
    keep: 70,         // z plné vesnice se surovina odveze tak, aby jí zbylo tolik % skladu
    recvMax: 80,      // příjemce se plní nejvýš do tolika % skladu
    mode: 'near',     // kam posílat: near = do nejbližší vesnice s místem, empty = do vesnice, která má suroviny nejmíň
    cap: 1000,        // nosnost jednoho obchodníka
    minSend: 1000,    // menší zásilky neposílat
    pauseMin: 10,     // „Poslat vše“: náhodná pauza mezi zásilkami od … (s)
    pauseMax: 20,     // … do (s)
    ropen: false,     // tabulka ostatních vesnic (příjemců) rozbalená
  };
  const RES = ['wood', 'stone', 'iron'];
  const RES_NAME = { wood: 'Dřevo', stone: 'Hlína', iron: 'Železo' };
  const RES_COLOR = { wood: '#8b5a2b', stone: '#c46a3a', iron: '#7a7f86' };
  const REQ_DELAY_MS = 250;

  // ================= POMOCNÉ =================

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
  const VERSION = '1.1';
  const STALE_MS = 5 * 60 * 1000;   // po téhle době se údaje před „Poslat vše“ načtou znovu
  const REOPEN_MS = 60 * 1000;      // při dalším otevření z rychlé volby se údaje starší než tohle načtou znovu
  let loadedAt = 0;                 // kdy se naposledy načetly vesnice
  const cfg = loadCfg();
  if (!['near', 'empty'].includes(cfg.mode)) cfg.mode = 'near';
  const loadJSON = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const saveJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* nic */ } };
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

  // hranice v nastavení musí dávat smysl: vyprázdnit pod hranici „plný“, příjemce plnit taky jen pod ni
  const lim = () => {
    const trigger = Math.max(1, Math.min(100, cfg.trigger));
    return { trigger, keep: Math.max(0, Math.min(cfg.keep, trigger - 1)), recvMax: Math.max(1, Math.min(cfg.recvMax, trigger - 1)) };
  };

  function gameMsg(text, isError) {
    try { if (window.UI) { isError ? window.UI.ErrorMessage(text, 4000) : window.UI.SuccessMessage(text, 2500); return; } } catch (e) { /* nic */ }
    console.log('[DK Plné sklady] ' + text);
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
  const WAY_KEY = 'dkPlne_way_' + gd.world;               // zásilky odeslané tímto skriptem (záloha, když nejde přečíst přehled transportů)
  const WAY_OTHER_KEYS = ['dkBalanc_way_' + gd.world, 'dkVystavba_way_' + gd.world];    // zásilky ze skriptů „Balanc surovin“ a „Suroviny do malých vesnic“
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
    try { const { doc } = await fetchHtml({ screen: 'overview_villages', mode: 'prod', page: -1 }); list = parseProduction(doc); }
    catch (e) { if (/botům/.test(e.message)) throw e; }
    // kontrola proti datům hry u aktuální vesnice – jiný formát přehledu (aplikace) se tím pozná
    const cur = list && list.find(v => v.id === +gd.village.id);
    const gv = gd.village || {};
    const broken = !list || list.every(v => !v.wood && !v.stone && !v.iron) || list.some(v => !v.storage || v.merchants == null) ||
      (cur && RES.some(r => gv[r] > 1000 && Math.abs((cur[r] || 0) - gv[r]) > Math.max(2000, gv[r] * 0.2)));
    if (broken) list = await loadViaMarket(list || await loadMyVillageList(), onProgress);
    villages = list.filter(v => !v.err);
    loadedAt = Date.now();
    await loadIncoming(onProgress);
    loadWorldSpeed();   // jen pro odhad příjezdu vlastních zásilek, nečeká se na něj
    return villages;
  }


  // ================= VÝPOČET =================
  // Plná vesnice = některé suroviny má (ve vesnici + na cestě do ní) aspoň „trigger“ % skladu.
  // Z plné vesnice se taková surovina odveze tak, aby jí zbylo „keep“ % skladu. Posílá se jen to, co ve vesnici opravdu leží.
  // Příjemce se plní nejvýš do „recvMax“ % skladu (počítá se i to, co k němu už jede) – nikdy se tedy nepřeplní.
  // Když obchodníci nestačí na všechno, veze se napřed surovina, která je ve vesnici nejvýš.
  const have = (v, r) => (v[r] || 0) + ((v.inc && v.inc[r]) || 0);   // ve vesnici + na cestě do ní
  const isFull = (v, r) => v.storage > 0 && have(v, r) >= lim().trigger / 100 * v.storage - 0.5;
  const anyFull = (v) => RES.some(r => isFull(v, r));

  function computePlan() {
    const L = lim();
    const off = new Set(cfg.off.map(Number));
    const vs = villages.filter(v => !off.has(v.id) && v.storage > 0);
    const plan = { vs, ships: [], after: new Map(), left: new Map(), noRoom: new Map(), merLeft: new Map(), full: villages.filter(v => v.storage > 0 && anyFull(v)) };
    const Z = () => ({ wood: 0, stone: 0, iron: 0 });
    const sur = new Map(), recv = new Map(vs.map(v => [v, Z()])), out = new Map(vs.map(v => [v, Z()]));
    for (const v of vs) {
      const s = Z();
      if (srcGroups.allowed(v.id)) for (const r of RES) if (isFull(v, r)) s[r] = Math.max(0, Math.floor(Math.min(v[r] || 0, have(v, r) - L.keep / 100 * v.storage) / 100 + 1e-9) * 100);
      sur.set(v, s);
    }
    // kolik se do vesnice ještě vejde (plná vesnice danou surovinu nepřijímá)
    const room = (b, r) => (isFull(b, r) ? 0 : Math.floor((L.recvMax / 100 * b.storage - have(b, r) - recv.get(b)[r]) / 100 + 1e-9) * 100);
    const ships = new Map();   // "odkud>kam" -> zásilka (víc dávek mezi stejnými vesnicemi se sloučí)
    const merLeft = new Map(vs.map(v => [v, v.merchants || 0]));
    const capFor = (a, b) => {
      const sh = ships.get(a.id + '>' + b.id);
      const old = sh ? sh.total : 0;
      return merLeft.get(a) * cfg.cap + (Math.ceil(old / cfg.cap) * cfg.cap - old);   // volní obchodníci + volné místo u posledního obchodníka této zásilky
    };
    const addShip = (a, b, d, r, amt) => {
      const key = a.id + '>' + b.id;
      let sh = ships.get(key);
      if (!sh) { sh = { v: a, to: b, d, send: Z(), total: 0, merchants: 0, key }; ships.set(key, sh); }
      sh.send[r] += amt;
      sur.get(a)[r] -= amt; recv.get(b)[r] += amt; out.get(a)[r] += amt;
      const before = Math.ceil(sh.total / cfg.cap);
      sh.total += amt;
      merLeft.set(a, merLeft.get(a) - (Math.ceil(sh.total / cfg.cap) - before));
    };
    const fillOf = (v, r) => (v[r] || 0) / v.storage;
    const maxFill = (v) => Math.max(...RES.map(r => (isFull(v, r) ? have(v, r) / v.storage : 0)));
    // nejplnější vesnice napřed
    const sources = vs.filter(v => RES.some(r => sur.get(v)[r] >= 100)).sort((a, b) => maxFill(b) - maxFill(a));
    const order = new Map(sources.map((v, i) => [v, i]));
    for (const a of sources) {
      const cand = vs.filter(b => b !== a).map(b => ({ b, d: dist(a, b) })).sort((x, y) => x.d - y.d);
      const dead = new Set(), noRoom = new Set();
      for (let guard = 0; guard < 20000; guard++) {
        // surovina, která je teď ve vesnici nejvýš (po odečtení už naplánovaného)
        const rs = RES.filter(r => sur.get(a)[r] >= 100 && !dead.has(r)).sort((x, y) => (fillOf(a, y) - out.get(a)[y] / a.storage) - (fillOf(a, x) - out.get(a)[x] / a.storage));
        if (!rs.length) break;
        const r = rs[0];
        let pick = null;
        if (cfg.mode === 'empty') {
          for (const c of cand) {
            if (room(c.b, r) < 100) continue;
            const f = (have(c.b, r) + recv.get(c.b)[r]) / c.b.storage;
            if (!pick || f < pick.f - 1e-9 || (Math.abs(f - pick.f) <= 1e-9 && c.d < pick.d)) pick = { ...c, f };
          }
        } else {
          pick = cand.find(c => room(c.b, r) >= 100) || null;
        }
        if (!pick) { dead.add(r); noRoom.add(r); continue; }
        const capNow = capFor(a, pick.b);
        if (capNow < 100) break;   // došli obchodníci
        const amt = Math.floor(Math.min(sur.get(a)[r], room(pick.b, r), capNow, cfg.cap) / 100 + 1e-9) * 100;
        if (amt < 100) { dead.add(r); continue; }
        addShip(a, pick.b, pick.d, r, amt);
      }
      plan.noRoom.set(a, noRoom);
    }
    // malé zásilky pod minimum zrušit (nevyplatí se na ně obchodníci)
    for (const [key, sh] of ships) {
      if (sh.total >= cfg.minSend) continue;
      for (const r of RES) { sur.get(sh.v)[r] += sh.send[r]; recv.get(sh.to)[r] -= sh.send[r]; out.get(sh.v)[r] -= sh.send[r]; }
      merLeft.set(sh.v, merLeft.get(sh.v) + Math.ceil(sh.total / cfg.cap));
      ships.delete(key);
    }
    for (const sh of ships.values()) { sh.total = sh.send.wood + sh.send.stone + sh.send.iron; sh.merchants = Math.ceil(sh.total / cfg.cap); }
    plan.ships = [...ships.values()].filter(sh => sh.total > 0).sort((x, y) => (order.get(x.v) - order.get(y.v)) || (x.d - y.d));
    plan.merLeft = merLeft;
    for (const v of vs) plan.left.set(v, sur.get(v));
    // stav po odeslání a po doručení všeho, co je na cestě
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
  let plan = { vs: [], ships: [], after: new Map(), left: new Map(), noRoom: new Map(), merLeft: new Map(), full: [] };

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
    for (const r of RES) av[r] = Math.max(0, Math.floor(((v[r] || 0) - lim().keep / 100 * (v.storage || 0)) / 100) * 100);   // pod „odvézt na … %“ se nejde ani při opravě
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
      #dkps{position:fixed;inset:4vh 3vw;z-index:100001;background:#f4e4bc;border:2px solid #7d510f;border-radius:8px;display:none;flex-direction:column;
        font:13px Verdana,Arial,sans-serif;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #dkps select{max-width:100%}
      #dkps .opts label{max-width:100%}
      #dkps .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#c1a264;border-bottom:1px solid #7d510f;border-radius:6px 6px 0 0}
      #dkps .hd b{flex:1;font-size:15px}
      #dkps .bd{flex:1;overflow:auto;padding:8px 10px}
      #dkps .row2{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px}
      #dkps input[type=number]{font-size:14px;padding:3px}
      #dkps .btn{font-size:13px;padding:5px 10px}
      #dkps .big{font-size:16px !important;padding:10px 18px !important;font-weight:bold}
      #dkps .opts{background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:6px 8px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:6px 14px}
      #dkps .sum{background:#fff8e6;border:1px solid #c1a264;border-radius:4px;padding:6px 8px;margin-bottom:8px}
      #dkps .o{color:#6b5a3a;font-size:11px}
      #dkps .warn{color:#8b0000}
      #dkps .why{color:#8b0000;font-size:11px;white-space:normal}
      #dkps b.good{color:#1d6b1d}
      #dkps b.bad{color:#b35a00}
      #dkps td.note{white-space:normal;font-size:11px;color:#6b3a00;min-width:150px;max-width:340px}
      #dkps details{margin-bottom:8px}
      #dkps summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dkps table{width:100%;border-collapse:collapse}
      #dkps th{background:#c1a264;padding:4px;text-align:left;white-space:nowrap}
      #dkps td{padding:4px;border-bottom:1px solid #e3d3a6;white-space:nowrap}
      #dkps td.n{text-align:right}
      #dkps tr.off td{opacity:.45}
      #dkps tr.ok td{background:#d8f0c8}
      #dkps tr.err td{background:#f6d0c8}
      #dkps tr.next td{outline:2px solid #2e7d32;outline-offset:-2px}
      #dkps .bar{display:inline-block;width:56px;height:8px;background:#e3d3a6;border-radius:2px;vertical-align:middle;overflow:hidden;margin-right:3px}
      #dkps .bar i{display:block;height:100%}
      #dkps .ic{display:inline-block;width:12px;height:12px;vertical-align:middle;margin:0 2px 0 4px;border-radius:2px}
      #dkps .ft{padding:8px 10px;border-top:1px solid #7d510f;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:#ead6a6;border-radius:0 0 6px 6px}
      #dkps .ft .st{flex:1;min-width:160px}
      #dkps .optbox{margin-bottom:8px;background:#fff8e6;border:1px solid #e3d3a6;border-radius:4px;padding:2px 8px}
      #dkps .optbox > summary{cursor:pointer;font-weight:bold;padding:4px 0}
      #dkps .optbox .opts{border:none;background:none;padding:4px 0;margin:0}
      @media (max-width:700px){
        #dkps{inset:0;border-radius:0;font-size:12px}
        /* tlačítka hned pod nadpisem – dole je překrývá lišta aplikace (Menu / Hra / Mapa / Účet) */
        #dkps .hd{order:-2;padding:6px 8px}
        #dkps .ft{order:-1;border-top:none;border-bottom:1px solid #7d510f;border-radius:0;padding:6px 8px;gap:6px}
        #dkps .ft .st{flex-basis:100%;order:3;font-size:11px;min-width:0}
        #dkps .big{flex:1 1 0;width:auto;font-size:14px !important;padding:8px 6px !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #dkps .bd{padding:6px 8px 120px}
        #dkps .btn{font-size:12px;padding:4px 8px}
        #dkps table,#dkps thead,#dkps tbody,#dkps tr{display:block;width:auto}
        #dkps thead{display:none}
        #dkps tr{border:1px solid #e3d3a6;border-radius:6px;margin-bottom:4px;padding:3px 6px;background:#fff8e6}
        /* buňky vedle sebe -> karta má 2–3 řádky místo 6 */
        #dkps td{display:inline-block;border:none;padding:1px 8px 1px 0;white-space:nowrap;vertical-align:middle}
        #dkps td.n{text-align:left}
        #dkps td.note{display:block;max-width:none;min-width:0}
        #dkps td.note:empty{display:none}
        #dkps td[data-l]::before{content:attr(data-l) ': ';color:#6b5a3a;font-size:10px}
        #dkps td:last-child .btn{padding:3px 10px}
        #dkps .sum{padding:4px 6px;font-size:12px}
        #dkps .sum .o{display:none}
      }`;
    document.head.appendChild(st);
  }

  function build() {
    injectStyles();
    const w = document.createElement('div');
    w.id = 'dkps';
    w.innerHTML = `
      <div class="hd"><b>📦 Plné sklady <span style="font-weight:normal;font-size:11px;opacity:.7">${VERSION}</span></b><button type="button" class="btn" data-close>✖</button></div>
      <div class="bd">
        <details class="optbox"><summary>⚙️ Nastavení</summary>
          <div class="opts">
          <label title="Vesnice se bere jako plná, když má některé suroviny (ve skladu + na cestě do ní) aspoň tolik % skladu.">Sklad je plný od <input type="number" data-trigger min="1" max="100" step="5" style="width:55px"> %</label>
          <label title="Z plné vesnice se surovina odveze tak, aby jí zbylo tolik % skladu.">Odvézt na <input type="number" data-keep min="0" max="99" step="5" style="width:55px"> % skladu</label>
          <label title="Příjemce se plní nejvýš do tolika % skladu (počítá se i to, co k němu už jede). Nikdy se tedy nepřeplní.">Příjemce plnit nejvýš do <input type="number" data-recvmax min="1" max="99" step="5" style="width:55px"> %</label>
          <label title="Nejbližší: obchodníci se rychle vrátí a můžou vozit znovu. Nejprázdnější: suroviny jdou tam, kde jich je nejmíň, i když je to dál.">Kam posílat <select data-mode>
            <option value="near">do nejbližší vesnice, kde je místo</option>
            <option value="empty">do vesnice, která má suroviny nejmíň</option></select></label>
          <label>Min. zásilka <input type="number" data-min min="0" step="500" style="width:70px"></label>
          <label>Nosnost obchodníka <input type="number" data-cap min="100" step="100" style="width:70px"></label>
          <label>Pauza u „Poslat vše“ <input type="number" data-pmin min="0" style="width:50px"> – <input type="number" data-pmax min="0" style="width:50px"> s</label>
        </div>
        </details>
        <div class="row2">
          <button type="button" class="btn" data-load>🔄 Načíst znovu</button>
        </div>
<div data-sgrow style="display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;margin-bottom:8px"></div>
        <div class="sum" data-sum>Načítám vesnice…</div>
        <div data-flist></div>
        <div data-slist></div>
        <details data-rbox${cfg.ropen ? ' open' : ''}><summary data-rsum>Ostatní vesnice</summary>
          <div class="row2" style="margin-top:4px"><button type="button" class="btn" data-all>✔ všechny</button><button type="button" class="btn" data-none>✖ žádná</button></div>
          <div data-rlist></div></details>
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
    const bindNum = (sel, key, min, max) => {
      const el = ui.q(sel);
      el.value = cfg[key];
      el.onchange = () => { cfg[key] = Math.min(max == null ? Infinity : max, Math.max(min, Math.round(Number(el.value) || 0))); el.value = cfg[key]; saveCfg(); replan(); };
    };
    bindNum('[data-trigger]', 'trigger', 1, 100);
    bindNum('[data-keep]', 'keep', 0, 99);
    bindNum('[data-recvmax]', 'recvMax', 1, 99);
    bindNum('[data-min]', 'minSend', 0);
    bindNum('[data-cap]', 'cap', 100);
    bindNum('[data-pmin]', 'pauseMin', 0);
    bindNum('[data-pmax]', 'pauseMax', 0);
    const modeSel = ui.q('[data-mode]');
    modeSel.value = cfg.mode;
    modeSel.onchange = () => { cfg.mode = modeSel.value; saveCfg(); replan(); };
    const rbox = ui.q('[data-rbox]');
    rbox.addEventListener('toggle', () => { if (cfg.ropen !== rbox.open) { cfg.ropen = rbox.open; saveCfg(); } });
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

  // přepočet plánu (po změně nastavení / výběru vesnic). Odeslané zásilky už jsou odečtené/přičtené v datech vesnic.
  function replan() {
    sent.clear();
    plan = computePlan();
    render();
  }

  // Jak plná vesnice dopadne: u každé suroviny, jestli po odeslání klesne pod hranici „plný“, a když ne, tak proč.
  function fullInfo(v, off) {
    const L = lim();
    const inn = !off.has(v.id);
    const af = plan.after.get(v);
    const out = { inn, st: { wood: 0, stone: 0, iron: 0 }, note: '' };
    if (!inn) { out.note = 'nezaškrtnutá – nic se z ní neposílá'; for (const r of RES) if (isFull(v, r)) out.st[r] = 1; return out; }
    if (srcGroups.blocked(v.id)) { out.note = 'není ve skupinách, ze kterých se posílá – nic se z ní neposílá'; for (const r of RES) if (isFull(v, r)) out.st[r] = 1; return out; }
    if (!af) return out;
    const low = (r) => RES_NAME[r].toLowerCase();
    const notes = [];
    const left = plan.merLeft.get(v) || 0;
    const stuck = RES.filter(r => isFull(v, r) && af[r] >= L.trigger / 100 * v.storage - 0.5);
    for (const r of stuck) out.st[r] = 1;
    // i když vesnice klesla pod hranici, může jí zbýt kus přebytku – ten se taky vysvětlí
    const part = RES.filter(r => isFull(v, r) && !stuck.includes(r) && (plan.left.get(v) || {})[r] >= Math.max(100, cfg.minSend));
    const why = (rs, pre) => {
      if (!rs.length) return;
      const names = rs.map(low).join(', ');
      const nr = plan.noRoom.get(v) || new Set();
      const wayOnly = rs.filter(r => (v[r] || 0) - ((plan.left.get(v) || {})[r] || 0) <= L.keep / 100 * v.storage + 100 && v.inc && v.inc[r] > 0);
      if (!v.merchantsAll && !v.merchants) notes.push(`${pre} ${names}: vesnice nemá obchodníky, nic poslat nemůže`);
      else if (rs.every(r => nr.has(r))) notes.push(`${pre} ${names}: není kam poslat – ostatní vesnice jsou nad ${L.recvMax} % skladu`);
      else if (left <= 0) notes.push(`${pre} ${names}: došli obchodníci (${v.merchants ? `všech ${v.merchants} volných` + (v.merchantsAll ? ' z ' + v.merchantsAll : '') + ' už je v plánu' : 'žádný volný' + (v.merchantsAll ? ' z ' + v.merchantsAll : '')})`);
      else if (wayOnly.length === rs.length) notes.push(`${pre} ${names}: to navíc sem teprve jede – co je na cestě, se dál neposílá`);
      else if (rs.some(r => nr.has(r))) notes.push(`${pre} ${names}: jinde už není dost místa (ostatní vesnice jsou nad ${L.recvMax} % skladu)`);
      else notes.push(`${pre} ${names}: zbytek by byl pod minimální zásilku`);
    };
    why(stuck, '▲');
    why(part, '• víc nejde –');
    out.note = notes.join(' · ');
    return out;
  }

  const bar = (p, r) => `<span class="bar"><i style="width:${Math.min(100, p)}%;background:${RES_COLOR[r]}"></i></span>`;

  function vTable(list, off, isFullTable) {
    const L = lim();
    return `<table><thead><tr><th></th><th>Vesnice</th><th>Sklad</th>${RES.map(r => `<th>${RES_NAME[r]} teď → potom</th>`).join('')}<th>Obch.</th>${isFullTable ? '<th>Poznámka</th>' : ''}</tr></thead><tbody>${
      list.map(v => {
        const inn = !off.has(v.id);
        const af = plan.after.get(v);
        const fi = isFullTable ? fullInfo(v, off) : null;
        return `<tr class="${inn ? '' : 'off'}"><td><input type="checkbox" data-vid="${v.id}"${inn ? ' checked' : ''}></td>
          <td data-l="Vesnice">${esc(v.name)} <span class="o">(${v.x}|${v.y})</span></td>
          <td class="n" data-l="Sklad">${fmt(v.storage)}</td>
          ${RES.map(r => {
            const now = pct(v[r], v.storage), full = isFull(v, r);
            const cls = isFullTable ? (full ? (fi.st[r] ? 'bad' : 'good') : '') : (af && Math.round(af[r]) !== Math.round(have(v, r)) ? 'good' : '');
            return `<td data-l="${RES_NAME[r]}">${bar(now, r)}${full ? `<b class="bad">${now} %</b>` : now + ' %'}` +
              (af && inn && (full || Math.round(af[r]) !== Math.round(have(v, r))) ? ` → <b class="${cls}">${pct(af[r], v.storage)} %${isFullTable && fi.st[r] ? ' ▲' : ''}</b>` : '') +
              (v.inc && v.inc[r] ? ` <span class="o" title="Na cestě do vesnice">🚚 +${fmt(v.inc[r])}</span>` : '') + '</td>';
          }).join('')}
          <td class="n" data-l="Obchodníci">${v.merchants ?? '?'}${v.merchantsAll ? '/' + v.merchantsAll : ''}</td>
          ${isFullTable ? `<td class="note"${fi.note ? ' data-l="Proč"' : ''}>${esc(fi.note)}</td>` : ''}</tr>`;
      }).join('')}</tbody></table>`;
  }

  function render() {
    if (!ui) return;
    srcGroups.render(ui.q('[data-sgrow]'), replan);
    const sumEl = ui.q('[data-sum]');
    const flist = ui.q('[data-flist]'), rlist = ui.q('[data-rlist]'), slist = ui.q('[data-slist]');
    if (!villages.length) { sumEl.textContent = busy ? 'Načítám vesnice…' : 'Klikni na „Načíst znovu“.'; flist.innerHTML = ''; rlist.innerHTML = ''; slist.innerHTML = ''; ui.q('[data-rsum]').textContent = 'Ostatní vesnice'; updateButtons(); return; }

    const L = lim();
    const off = new Set(cfg.off.map(Number));
    const todo = plan.ships.filter(s => !sent.has(s.key));
    const tot = { wood: 0, stone: 0, iron: 0 };
    for (const s of todo) for (const r of RES) tot[r] += s.send[r];
    const full = plan.full.slice().sort((a, b) => Math.max(...RES.map(r => have(b, r) / b.storage)) - Math.max(...RES.map(r => have(a, r) / a.storage)));
    const fullSet = new Set(full);
    const rest = villages.filter(v => !fullSet.has(v) && v.storage > 0).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    const stay = full.filter(v => RES.some(r => fullInfo(v, off).st[r])).length;
    sumEl.innerHTML = (full.length
      ? `📦 Plný sklad (některé suroviny aspoň <b>${L.trigger} %</b>) má <b>${full.length}</b> z ${villages.length} vesnic. Odveze se na <b>${L.keep} %</b>, příjemci se plní nejvýš do <b>${L.recvMax} %</b>.<br>` +
        (todo.length
          ? `Zbývá <b>${todo.length}</b> zásilek: ${RES.map(r => `${RES_NAME[r]} ${fmt(tot[r])}`).join(' · ')}`
          : (plan.ships.length ? '✅ Všechno odesláno.' : '⚠️ Není co poslat – důvod je u každé vesnice v poznámce.')) +
        (stay ? `<div class="warn">▲ ${stay} ${stay === 1 ? 'vesnice zůstane' : 'vesnic zůstane'} i potom nad ${L.trigger} % – proč, je v poznámce.</div>` : '')
      : `✅ Žádná z ${villages.length} vesnic nemá sklad nad <b>${L.trigger} %</b>. Není co rozesílat.`) +
      wayHtml() +
      (todo.length && Date.now() - loadedAt > STALE_MS ? `<div class="warn">⏱ Údaje jsou ${Math.round((Date.now() - loadedAt) / 60000)} min staré. „Poslat vše“ si je napřed načte znovu; při posílání po jedné klikni na „Načíst znovu“.</div>` : '') +
      (failedCount() ? `<div class="warn">❌ Nepovedlo se ${failedCount()} zásilek – důvod je u každé v seznamu.</div>` : '') +
      (full.length ? `<div class="o">Nikdy se nepošle víc, než se vejde do skladu příjemce. Když zásilka neprojde, skript si ověří skutečný stav vesnice a pošle, co opravdu jde.</div>` : '');

    flist.innerHTML = full.length ? `<div style="font-weight:bold;padding:4px 0">📦 Plné vesnice – kolik % skladu teď → kolik po odeslání</div>` +
      `<div class="o" style="margin-bottom:4px"><b style="color:#1d6b1d">Zeleně</b> = po odeslání klesne pod ${L.trigger} %. <b style="color:#b35a00">Oranžově</b> ▲ = zůstane plná – proč, je v poznámce. Odškrtnutá vesnice se neúčastní.</div>` +
      vTable(full, off, true) : '';
    ui.q('[data-rsum]').textContent = `Ostatní vesnice (${rest.length}) – příjemci; odškrtnutá se neúčastní`;
    rlist.innerHTML = rest.length ? vTable(rest, off, false) : '';
    ui.w.querySelectorAll('[data-vid]').forEach(cb => {
      cb.onchange = () => {
        const s = new Set(cfg.off.map(Number));
        if (cb.checked) s.delete(+cb.dataset.vid); else s.add(+cb.dataset.vid);
        cfg.off = [...s]; saveCfg(); replan();
      };
    });

    // zásilky
    slist.innerHTML = plan.ships.length ? `<div style="font-weight:bold;padding:8px 0 4px">🚚 Zásilky</div><table><thead><tr><th>Z vesnice</th><th>Do vesnice</th><th>Vzdál.</th><th>Pošle se</th><th>Obch.</th><th></th></tr></thead><tbody>${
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
    const wasHidden = ui.w.style.display !== 'flex';
    ui.w.style.display = 'flex';
    // při každém otevření z rychlé volby čerstvé údaje (když nejsou pár vteřin staré)
    if (!villages.length || (wasHidden && Date.now() - loadedAt > REOPEN_MS)) reload(); else render();
  }

  // ================= START =================
  // z rychlé volby: okno se otevře a hned načte vesnice; další kliknutí ho znovu otevře a údaje obnoví
  window.__dkPlne = { open };
  open();
})();
