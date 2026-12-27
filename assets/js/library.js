/* MONTLINO digital fabric library
 * Everything on screen (options, counts, examples) is derived from data/fabrics.json – nothing about a
 * particular fabric or collection is written here, so new fabrics and collections appear by themselves. */
(async function () {
  const { loadDB, esc, normCode, toast, whatsappLink, siteUrl, FIBRE_COLOURS } = MONTLINO;
  const $ = s => document.querySelector(s);
  const PAGE_SIZE = 24;
  const TITLE = document.title;
  const results = $('#results');
  let db;
  try { db = await loadDB(); }
  catch (e) { $('#count').textContent = ''; results.innerHTML = `<p class="empty">${esc(e.message)}. If you opened this file directly, serve the folder over http instead.</p>`; return; }

  const admin = new URLSearchParams(location.search).has('admin');
  const num = n => n.toLocaleString('en-GB');
  const FAMILY_SWATCH = { Blue: '#2f55c4', Grey: '#8b8d90', Beige: '#cdbf9c', Orange: '#b4582e', Pink: '#b7355f', Teal: '#2f8e96', Green: '#4d7a52', Brown: '#6b4a34', Red: '#a12b2b', Yellow: '#d6b13c', White: '#f2efe8', Black: '#1c1b19', Purple: '#5d4377' };
  const SYNONYMS = { solid: 'plain', grey: 'gray', lycra: 'elastane spandex' };   // words a tailor may type instead

  // ---- search index: one small record per fabric, built once ----------------------------------
  const fold = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const compact = s => fold(s).replace(/[^a-z0-9]/g, '');
  const withSynonyms = t => Object.keys(SYNONYMS).reduce((o, k) => t.includes(k) ? o + ' ' + SYNONYMS[k] : o, t);
  const collections = new Map(db.collections.map((c, i) => [c.id, { ...c, order: i, total: 0 }]));
  const recs = db.fabrics.map(f => {
    if (!collections.has(f.collection)) collections.set(f.collection, { id: f.collection, name: f.collection, order: collections.size, total: 0 });
    const c = collections.get(f.collection); c.total++;
    const desc = withSynonyms(fold([f.name, f.description, f.colour_family, f.category, f.weave, f.finish].filter(Boolean).join(' ')));
    const comp = withSynonyms(fold(f.composition));
    const parts = f.composition_parts || [...String(f.composition || '').matchAll(/([\d.]+)\s*%\s*([^\d%]+)/g)].map(m => ({ pct: +m[1], fibre: m[2].trim() }));
    return {
      f, desc, order: c.order,
      raw: compact(f.code), code: normCode(f.code),
      text: [fold(f.code), desc, comp, fold(f.collection), fold(c.name), fold(c.short), fold(f.width)].join(' '),
      parts: parts.map(p => ({ pct: +p.pct, words: ' ' + withSynonyms(fold(p.fibre)) })),
      collection: f.collection, pattern: f.category, weave: f.weave, colour: f.colour_family,
    };
  });

  // ---- what each filter field means --------------------------------------------------------------
  const FACETS = ['collection', 'pattern', 'weave', 'colour'];         // options with counts
  const TEXTS = ['q', 'code', 'name', 'comp'];                         // typed
  const LABELS = { q: 'Search', collection: 'Collection', code: 'Code', name: 'Name', comp: 'Composition', pattern: 'Pattern', weave: 'Weave', colour: 'Colour' };
  const typedIn = s => /[\p{L}\p{N}]/u.test(s);                        // more than spaces and punctuation
  const words = s => fold(s).split(/[\s,]+/).filter(typedIn);

  // One typed code. "wls2", "WLS-2" and "wls02" all find WLS-02; a typed zero is taken literally so "WLS-02" does not also list WLS-21.
  function codeTest(typed) {
    const raw = compact(typed), norm = normCode(typed);
    if (!raw) return () => false;
    if (/(^|[a-z])0/.test(raw) && recs.some(r => r.raw.includes(raw))) return r => r.raw.includes(raw);
    return r => r.raw.includes(raw) || r.code.includes(norm);
  }
  // "wls 2" is one code, "wool 88" is two words: join letters + number only when a code really starts that way
  function joinCodes(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const next = list[i + 1];
      if (next && /[a-z]$/.test(list[i]) && /^\d/.test(compact(next))) {
        const raw = compact(list[i] + next), norm = normCode(raw);
        if (recs.some(r => r.raw.startsWith(raw) || r.code.startsWith(norm))) { out.push(raw); i++; continue; }
      }
      out.push(list[i]);
    }
    return out;
  }
  const every = tests => r => tests.every(t => t(r));
  const TESTS = {
    q: v => every(joinCodes(words(v)).map(w => { const c = codeTest(w); return r => r.text.includes(w) || c(r); })),
    code: v => every(joinCodes(words(v)).map(codeTest)),
    name: v => every(words(v).map(w => r => r.desc.includes(w))),
    // "88 wool", "wool 88%", "silk", "78 wool 11 linen": a number belongs to the fibre next to it
    comp: v => {
      const t = (fold(v).match(/\d+(?:\.\d+)?|\p{L}+/gu) || []).filter(x => !/^(and|with|blend|mix|pure|pct|percent)$/.test(x));
      const isNum = x => /^\d/.test(x);
      const read = numberFirst => {
        const out = [];
        for (let i = 0; i < t.length; i++) {
          const a = t[i], b = t[i + 1];
          if (b !== undefined && isNum(a) !== isNum(b) && isNum(a) === numberFirst) { out.push(isNum(a) ? [a, b] : [b, a]); i++; }
          else out.push(isNum(a) ? [a, null] : [null, a]);
        }
        return out;
      };
      const has = (r, [n, w]) => r.parts.some(p => (!w || p.words.includes(' ' + w)) && (n === null || (w ? p.pct === +n : String(p.pct).startsWith(n))));
      const loose = way => way.filter(([n, w]) => n !== null && !w).length;       // numbers left without a fibre
      const ways = [read(true), read(false)], best = Math.min(...ways.map(loose));
      const sensible = ways.filter(w => loose(w) === best);
      return r => sensible.some(way => way.every(c => has(r, c)));
    },
  };

  // ---- state <-> URL ------------------------------------------------------------------------------
  const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  const by = key => (a, b) => collator.compare(a.f[key] || '', b.f[key] || '');
  const SORTS = { code: by('code'), name: by('name'), colour: by('colour_family'), new: (a, b) => by('added')(b, a) };
  const options = Object.fromEntries(FACETS.map(k => [k, k === 'collection' ? [...collections.keys()]
    : [...new Set(recs.map(r => r[k]).filter(Boolean))].sort(collator.compare)]));
  const blank = () => ({ q: '', code: '', name: '', comp: '', collection: [], pattern: [], weave: [], colour: [], sort: 'code', page: 1 });
  let state = blank();

  function readURL() {
    const sp = new URLSearchParams(location.search), s = blank();
    TEXTS.forEach(k => { s[k] = sp.get(k) || ''; });
    FACETS.forEach(k => { s[k] = [...new Set(sp.getAll(k).map(v => options[k].find(o => fold(o) === fold(v))).filter(Boolean))]; });
    s.collection.length = Math.min(s.collection.length, 1);
    if (SORTS[sp.get('sort')]) s.sort = sp.get('sort');
    s.page = Math.max(1, parseInt(sp.get('page'), 10) || 1);
    return s;
  }
  function query(s) {
    const sp = new URLSearchParams(location.search);                    // keep parameters that are not ours (admin, utm…)
    [...TEXTS, ...FACETS, 'sort', 'page'].forEach(k => sp.delete(k));
    TEXTS.forEach(k => { if (s[k].trim()) sp.set(k, s[k].trim()); });
    FACETS.forEach(k => s[k].forEach(v => sp.append(k, v)));
    if (s.sort !== 'code') sp.set('sort', s.sort);
    if (s.page > 1) sp.set('page', s.page);
    return sp.toString() ? '?' + sp : '';
  }
  // Clicks add a history entry so Back undoes them; a run of typing in one field is a single entry.
  let typing = null, timer = 0;
  function saveURL(push) {
    clearTimeout(timer); timer = 0;
    const url = location.pathname + query(state) + location.hash;
    if (url === location.pathname + location.search + location.hash) return;
    try { history[push ? 'pushState' : 'replaceState'](null, '', url); } catch { /* browser rate limit: the next change saves it */ }
  }
  function saveTyping(field) {
    const first = typing !== field; typing = field;
    if (first) saveURL(true);
    else { clearTimeout(timer); timer = setTimeout(saveURL, 250); }
  }
  const flushURL = () => { if (timer) saveURL(false); };

  // ---- filtering ----------------------------------------------------------------------------------
  const sorted = {};
  const inOrder = key => sorted[key] ||= recs.slice().sort((a, b) => a.order - b.order || SORTS[key](a, b) || SORTS.code(a, b));
  function run() {
    const tests = [];
    TEXTS.forEach(k => { if (typedIn(state[k])) tests.push([k, TESTS[k](state[k])]); });
    FACETS.forEach(k => { if (state[k].length) tests.push([k, r => state[k].includes(r[k])]); });
    // One pass gives the result and, for every option, how many fabrics it would show with the other filters kept.
    const counts = Object.fromEntries(FACETS.map(k => [k, new Map()])), without = {};
    const add = (k, r) => counts[k].set(r[k], (counts[k].get(r[k]) || 0) + 1);
    let list = [];
    for (const r of inOrder(state.sort)) {
      let missed = 0, key = null;
      for (const [k, test] of tests) if (!test(r)) { key = k; if (++missed > 1) break; }
      if (!missed) { list.push(r); FACETS.forEach(k => add(k, r)); }
      else if (missed === 1) { without[key] = (without[key] || 0) + 1; if (counts[key]) add(key, r); }
    }
    // a complete code goes to the top, whatever the sort order
    const typed = normCode(state.code || state.q), exact = typed && list.find(r => r.code === typed);
    if (exact) list = [exact, ...list.filter(r => r !== exact && r.order === exact.order), ...list.filter(r => r.order !== exact.order)];
    return { list, counts, without };
  }

  // ---- filter panel ---------------------------------------------------------------------------------
  const collectionLabel = id => { const c = collections.get(id); return c.name && c.name !== id ? `${id} · ${c.name}` : id; };
  const dotColour = v => FAMILY_SWATCH[v] || (recs.find(r => r.colour === v && r.f.palette?.length)?.f.palette[0]) || '#999';
  $('#f-collection').innerHTML = ['', ...options.collection].map(v => `<option value="${esc(v)}"></option>`).join('');
  ['pattern', 'weave', 'colour'].forEach(k => {
    $('#f-' + k).innerHTML = options[k].map(v => `<label class="fopt"><input type="checkbox" data-filter="${k}" value="${esc(v)}"><span>${k === 'colour'
      ? `<i class="dot" style="background:${esc(dotColour(v))}"></i>` : ''}<span class="t">${esc(v)}</span><span class="n"></span></span></label>`).join('');
  });
  const sample = recs[0];
  if (sample) {
    const p = sample.f.composition_parts || [];
    $('#f-code').placeholder = `e.g. ${sample.f.code}`;
    $('#f-name').placeholder = `e.g. ${sample.f.name}`;
    $('#f-comp').placeholder = p.length ? `e.g. ${p[0].pct} ${p[0].fibre.toLowerCase()}${p[2] ? ', ' + p[2].fibre.toLowerCase() : ''}` : '';
  }
  const inputs = [...document.querySelectorAll('[data-filter]')];
  function syncControls() {
    $('#q').value = state.q; $('#sort').value = state.sort;
    inputs.forEach(el => {
      const v = state[el.dataset.filter];
      if (el.type === 'checkbox') el.checked = v.includes(el.value);
      else el.value = Array.isArray(v) ? v[0] || '' : v;
    });
  }
  function drawCounts(counts) {
    inputs.forEach(el => {
      if (el.type !== 'checkbox') return;
      const n = counts[el.dataset.filter].get(el.value) || 0, opt = el.closest('.fopt');
      opt.querySelector('.n').textContent = num(n); opt.classList.toggle('none', !n && !el.checked);
    });
    const all = [...counts.collection.values()].reduce((a, b) => a + b, 0);
    [...$('#f-collection').options].forEach(o => { o.textContent = o.value ? `${collectionLabel(o.value)} (${num(counts.collection.get(o.value) || 0)})` : `All collections (${num(all)})`; });
  }

  // ---- results ---------------------------------------------------------------------------------------
  let view = 'grid';
  try { if (localStorage.getItem('montlino-view') === 'list') view = 'list'; } catch { /* storage blocked: use the grid */ }
  const repeat = f => f.pattern_repeat_cm ? `${f.pattern_repeat_cm[0]} × ${f.pattern_repeat_cm[1]} cm` : '';
  const fibres = f => String(f.composition || '').replace(/% /g, '%\u00a0');      // never break a line between 3% and Lycra
  const noRepeat = f => f.category === 'Solid' ? 'Plain – no repeat' : 'Not measured';
  const href = f => '#' + encodeURIComponent(f.code);
  const badge = f => admin && f.qa && f.qa.status !== 'ok' ? '<span class="tag review-badge">Review</span>' : '';
  const thumb = (f, i) => `<img ${i < 4 ? '' : 'loading="lazy" '}decoding="async" src="${esc(f.images.thumb)}" alt="" width="480" height="360">`;
  const card = (f, i) => `<li class="card" data-code="${esc(f.code)}"><a href="${esc(href(f))}">
      <span class="ph">${thumb(f, i)}${badge(f)}</span>
      <span class="code">${esc(f.code)}</span><span class="name">${esc(f.name)}</span><span class="sub">${[f.weave, f.category].filter(Boolean).map(esc).join(' · ')}</span></a></li>`;
  const row = (f, i) => {
    const cell = (cls, label, value) => `<span class="${cls}"><span class="k">${label} </span>${esc(value) || '–'}</span>`;
    return `<li class="lrow" data-code="${esc(f.code)}"><span class="ph">${thumb(f, i)}</span>
      <a class="main" href="${esc(href(f))}"><span class="code">${esc(f.code)}</span> <span class="name">${esc(f.name)}</span>${badge(f)}</a>
      ${cell('comp', 'Composition', fibres(f))}${cell('weave', 'Weave', f.weave)}${cell('pat', 'Pattern', f.category)}${cell('wid', 'Width', f.width)}
      <span class="rep${f.pattern_repeat_cm ? '' : ' nil'}"><span class="k">Repeat </span>${repeat(f) || `<span title="${noRepeat(f)}">–</span>`}</span>
      <a class="btn ghost sm try" href="builder.html?jacket=${encodeURIComponent(f.code)}" aria-label="Try on ${esc(f.code)} ${esc(f.name)} in the suit builder">Try on</a></li>`;
  };
  const LIST_HEAD = '<div class="lhead" aria-hidden="true"><span></span><span>Code</span><span>Name</span><span>Composition</span><span>Weave</span><span>Pattern</span><span>Width</span><span>Repeat</span><span></span></div>';

  function chips() {
    const out = [];
    const chip = (k, v, text) => out.push(`<button type="button" class="fchip" data-key="${k}" data-val="${esc(v)}" aria-label="Remove filter ${LABELS[k]}: ${esc(text)}"><span class="lbl">${LABELS[k]}</span>${esc(text)}<b aria-hidden="true">×</b></button>`);
    if (typedIn(state.q)) chip('q', '', state.q.trim());
    state.collection.forEach(v => chip('collection', v, v));
    ['code', 'name', 'comp'].forEach(k => { if (typedIn(state[k])) chip(k, '', state[k].trim()); });
    ['pattern', 'weave', 'colour'].forEach(k => state[k].forEach(v => chip(k, v, v)));
    return out;
  }
  function removeFilter(k, v) {
    state[k] = Array.isArray(state[k]) ? state[k].filter(x => x !== v) : '';
    state.page = 1; typing = null; syncControls(); update(); saveURL(true);
  }
  function clearAll() {
    state = { ...blank(), sort: state.sort };
    typing = null; syncControls(); update(); saveURL(true);
  }

  function emptyState(without) {
    const active = [...TEXTS.filter(k => typedIn(state[k])), ...FACETS.filter(k => state[k].length)];
    const ways = active.filter(k => without[k]).sort((a, b) => without[b] - without[a]).slice(0, 3);
    const value = k => Array.isArray(state[k]) ? state[k].join(', ') : `“${state[k].trim()}”`;
    return `<div class="empty"><h2>No fabric matches all of these filters</h2>
      ${ways.length ? `<p>Remove one of them to see results:</p><div class="ways">${ways.map(k => `<button type="button" class="btn ghost sm" data-drop="${k}">Without ${esc(LABELS[k].toLowerCase())} ${esc(value(k))} <span class="n">${num(without[k])}</span></button>`).join('')}</div>`
        : `<p>Check the spelling, or search by code${sample ? `, for example <b>${esc(sample.f.code)}</b>` : ''}.</p>`}
      <button type="button" class="btn" data-clear-all>Clear all filters</button></div>`;
  }

  function pager(page, pages) {
    const el = $('#pager');
    el.hidden = pages < 2;
    if (el.hidden) { el.innerHTML = ''; return; }
    const link = (p, text, cls, extra = '') => `<a class="${cls}" href="${esc(location.pathname + query({ ...state, page: p }))}" data-page="${p}" ${extra}>${text}</a>`;
    const near = [...new Set([1, page - 1, page, page + 1, pages])].filter(p => p >= 1 && p <= pages);
    const nums = near.map((p, i) => (i && p - near[i - 1] > 1 ? '<span class="gap">…</span>' : '') + link(p, num(p), 'pg', `aria-label="Page ${p}"${p === page ? ' aria-current="page"' : ''}`)).join('');
    const end = (on, p, text) => on ? link(p, text, 'btn ghost') : `<span class="btn ghost off" aria-hidden="true">${text}</span>`;
    el.innerHTML = end(page > 1, page - 1, 'Previous') + `<span class="nums">${nums}</span><span class="of">Page ${num(page)} of ${num(pages)}</span>` + end(page < pages, page + 1, 'Next');
  }

  let drawn = null;                                                      // the query the screen currently shows
  function update() {
    const { list, counts, without } = run();
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    state.page = Math.min(state.page, pages);
    const from = (state.page - 1) * PAGE_SIZE, items = list.slice(from, from + PAGE_SIZE);

    drawCounts(counts);
    $('#clear').hidden = !state.q;
    const active = chips(), inPanel = active.length - (typedIn(state.q) ? 1 : 0);
    $('#active').hidden = !active.length;
    $('#active').innerHTML = active.join('') + (active.length ? '<button type="button" class="linkbtn" data-clear-all>Clear all</button>' : '');
    document.querySelectorAll('.fp-head [data-clear-all],.fs-head [data-clear-all]').forEach(b => { b.hidden = !active.length; });
    $('#badge').hidden = !inPanel; $('#badge').textContent = inPanel;
    $('#open-filters').setAttribute('aria-label', inPanel ? `Filters, ${inPanel} active` : 'Filters');
    const noun = list.length === 1 ? 'fabric' : 'fabrics';
    $('#count').innerHTML = list.length ? `<b>${num(from + 1)}–${num(from + items.length)}</b> of <b>${num(list.length)}</b><i> ${noun}</i>` : '<b>0</b> fabrics';
    $('#fs-count').textContent = list.length ? `Show ${num(list.length)} ${noun}` : 'No matching fabrics';

    const groups = new Map();
    items.forEach((r, i) => { if (!groups.has(r.collection)) groups.set(r.collection, []); groups.get(r.collection).push(view === 'list' ? row(r.f, i) : card(r.f, i)); });
    results.innerHTML = !list.length ? emptyState(without) : [...groups].map(([id, html]) => {
      const c = collections.get(id), n = list.reduce((a, r) => a + (r.collection === id), 0);
      return `<section class="collection" id="c-${esc(id)}" aria-label="${esc(collectionLabel(id))}">
        <div class="collection-head">
          <div><div class="eyebrow">Collection · ${esc(id)} · ${n === c.total ? `${num(n)} fabric${n === 1 ? '' : 's'}` : `${num(n)} of ${num(c.total)} fabrics`}</div>
            <h2>${esc(c.name)}</h2>${c.tagline ? `<p>${esc(c.tagline)}</p>` : ''}</div>
          ${c.pdf ? `<a class="btn ghost sm" href="${esc(c.pdf)}" target="_blank" rel="noopener" aria-label="${esc(id)} collection PDF">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 21h14"/></svg><span><span class="w">Collection </span>PDF</span></a>` : ''}
        </div>
        ${view === 'list' ? LIST_HEAD + `<ul class="flist">${html.join('')}</ul>` : `<ul class="grid">${html.join('')}</ul>`}</section>`;
    }).join('');
    pager(state.page, pages);
    drawn = query(state);
  }

  // ---- events ---------------------------------------------------------------------------------------
  function onType(el, key) {
    state[key] = el.value; state.page = 1;
    update(); saveTyping(key);
  }
  $('#q').addEventListener('input', e => onType(e.target, 'q'));
  $('#clear').addEventListener('click', () => { removeFilter('q'); $('#q').focus(); });
  $('#search').addEventListener('submit', e => { e.preventDefault(); $('#q').blur(); });       // hides the phone keyboard
  $('#ff').addEventListener('input', e => {
    const el = e.target, key = el.dataset.filter; if (!key) return;
    if (el.type === 'search') return onType(el, key);
    state[key] = el.type === 'checkbox' ? inputs.filter(i => i.dataset.filter === key && i.checked).map(i => i.value) : el.value ? [el.value] : [];
    state.page = 1; typing = null; update(); saveURL(true);
  });
  $('#ff').addEventListener('submit', e => { e.preventDefault(); if (sheet.open) sheet.close(); });
  document.addEventListener('change', () => { flushURL(); typing = null; });                    // field left: finish its history entry
  $('#sort').addEventListener('change', e => { state.sort = e.target.value; state.page = 1; update(); saveURL(true); });
  document.addEventListener('click', e => {
    if (!e.target.closest('[data-clear-all]')) return;
    clearAll();
    if (!sheet.open && !e.target.closest('.fpanel')) $('#count').focus({ preventScroll: true });
  });
  $('#active').addEventListener('click', e => {
    const b = e.target.closest('.fchip'); if (!b) return;
    const i = [...$('#active').children].indexOf(b);
    removeFilter(b.dataset.key, b.dataset.val);
    ($('#active').querySelectorAll('.fchip')[i] || $('#active .fchip:last-of-type') || $('#count')).focus({ preventScroll: true });
  });
  results.addEventListener('click', e => {
    const drop = e.target.closest('[data-drop]');
    if (drop) { const k = drop.dataset.drop; state[k] = blank()[k]; removeFilter(k); $('#count').focus({ preventScroll: true }); return; }
    const a = e.target.closest('a[href^="#"]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); flushURL(); typing = null;
    history.pushState({ detail: true }, '', a.getAttribute('href')); route();
  });
  $('#pager').addEventListener('click', e => {
    const a = e.target.closest('[data-page]'); if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); state.page = +a.dataset.page; typing = null; update(); saveURL(true);
    $('#count').focus({ preventScroll: true }); $('.lib-main').scrollIntoView();
  });
  document.querySelector('.viewtoggle').addEventListener('click', e => {
    const b = e.target.closest('[data-view]'); if (!b || b.dataset.view === view) return;
    view = b.dataset.view; drawView(); update();
    try { localStorage.setItem('montlino-view', view); } catch { /* storage blocked: applies to this visit only */ }
  });
  const drawView = () => document.querySelectorAll('.viewtoggle [data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === view));

  // the filter form lives in the side panel on wide screens and in a sheet on phones and tablets
  const sheet = $('#fsheet'), wide = matchMedia('(min-width:1000px)');
  function placeFilters() {
    $(wide.matches ? '#fpanel-slot' : '#fsheet-slot').append($('#ff'));
    $('#q').placeholder = wide.matches ? 'Search everything – code, name, collection, colour, composition' : 'Search fabrics';
    if (wide.matches && sheet.open) sheet.close();
  }
  wide.addEventListener('change', placeFilters);
  $('#open-filters').addEventListener('click', () => { sheet.showModal(); $('#fsheet-slot').scrollTop = 0; });
  $('#fs-close').addEventListener('click', () => sheet.close());
  $('#fs-show').addEventListener('click', () => { sheet.close(); if ($('.lib-main').getBoundingClientRect().top < 0) $('.lib-main').scrollIntoView(); });
  sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });

  const latest = db.updated ? new Date(db.updated + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const stat = (n, one, many) => `<div><b>${num(n)}</b>${n === 1 ? one : many}</div>`;
  $('#stats').innerHTML = stat(recs.length, 'fabric', 'fabrics') + stat(collections.size, 'collection', 'collections') + stat(options.pattern.length, 'pattern type', 'pattern types')
    + (latest ? `<div><b>${esc(latest)}</b>last updated</div>` : '');

  // ---- detail sheet -------------------------------------------------------------------------
  const dlg = $('#detail');
  function openDetail(f) {
    const c = collections.get(f.collection);
    const parts = f.composition_parts || [];
    const bar = parts.map(p => `<i style="width:${p.pct}%;background:${FIBRE_COLOURS[p.fibre] || '#999'}" title="${p.pct}% ${esc(p.fibre)}"></i>`).join('');
    const legend = parts.map(p => `<span><i style="background:${FIBRE_COLOURS[p.fibre] || '#999'}"></i>${p.pct}% ${esc(p.fibre)}</span>`).join('');
    const rep = f.pattern_repeat_cm ? `${repeat(f)} <span class="sub">(approx.)</span>` : noRepeat(f);
    const link = siteUrl('index.html' + href(f));
    const wa = whatsappLink(db, `Hello MONTLINO, I would like to enquire about fabric ${f.code} – ${f.name} (${f.composition}, ${f.width}).\n${link}`);
    const code = encodeURIComponent(f.code);
    dlg.dataset.code = f.code;
    dlg.innerHTML = `<div class="sheet">
      <button class="close" aria-label="Close">×</button>
      <div class="viewer">
        <div class="stage" id="stage" role="button" tabindex="0" aria-label="Zoom the fabric image" aria-pressed="false"><img src="${esc(f.images.swatch)}" alt="${esc(f.name)} – digital fabric image"></div>
        <div class="tabs" role="group" aria-label="Image">
          <button class="chip" data-view="swatch" aria-pressed="true">Digital fabric</button>
          <button class="chip" data-view="repeat" aria-pressed="false">Repeat preview</button>
          <button class="chip" data-view="source" aria-pressed="false">Original swatch photo</button>
        </div>
      </div>
      <div class="info">
        <div class="eyebrow">${esc(c.short || f.collection)}</div>
        <h2 id="d-title">${esc(f.name)}</h2>
        <div class="code" style="font-size:16px">${esc(f.code)}</div>
        <table class="spec">
          <tr><th scope="row">Collection</th><td>${esc(collectionLabel(f.collection))}</td></tr>
          <tr><th scope="row">Fabric code</th><td>${esc(f.code)}</td></tr>
          <tr><th scope="row">Composition</th><td>${esc(fibres(f)) || '—'}<div class="bar" aria-hidden="true">${bar}</div><div class="legend" aria-hidden="true">${legend}</div></td></tr>
          <tr><th scope="row">Category</th><td>${esc(f.weave)} · ${esc(f.category)}</td></tr>
          <tr><th scope="row">Width / finish</th><td>${esc(f.width)} · ${esc(f.finish)}</td></tr>
          <tr><th scope="row">Pattern repeat</th><td>${rep}</td></tr>
          <tr><th scope="row">Colours</th><td><div class="pal">${(f.palette || []).map(h => `<i style="background:${esc(h)}" title="${esc(h)}"></i>`).join('')}</div></td></tr>
        </table>
        <div class="actions">
          <a class="btn" href="builder.html?jacket=${code}">Try as jacket</a>
          <a class="btn" href="builder.html?trousers=${code}">Try as trousers</a>
          <a class="btn ghost" href="builder.html?jacket=${code}&trousers=${code}">Full suit</a>
        </div>
        <div class="actions">
          <a class="btn accent sm" href="${esc(wa)}" target="_blank" rel="noopener">Enquire on WhatsApp</a>
          <button class="btn ghost sm" id="copy">Copy link</button>
          <a class="btn ghost sm" href="${esc(f.images.swatch)}" download="MONTLINO_${esc(f.code)}.jpg">Download image</a>
        </div>
        <p class="note">Digital image produced from the swatch photograph: straightened to the grain, lighting evened out, label area rebuilt from the same cloth. Tap the image to zoom.</p>
        ${admin && f.qa ? `<p class="note"><b>QA:</b> ${esc(f.qa.status)} · label: ${esc(f.qa.label_source)} · rotation ${esc(f.qa.rotation_deg)}° · pattern score ${esc(f.qa.pattern_score)}${(f.qa.notes || []).length ? '<br>' + f.qa.notes.map(esc).join('<br>') : ''}</p>` : ''}
      </div></div>`;
    const stage = dlg.querySelector('#stage'), img = stage.querySelector('img');
    const zoom = on => { stage.classList.toggle('zoom', on); stage.setAttribute('aria-pressed', on); };
    dlg.querySelector('.tabs').addEventListener('click', e => {
      const b = e.target.closest('[data-view]'); if (!b) return;
      dlg.querySelectorAll('[data-view]').forEach(x => x.setAttribute('aria-pressed', x === b));
      zoom(false); stage.classList.toggle('contain', b.dataset.view === 'source');
      if (b.dataset.view === 'repeat') {
        img.style.display = 'none';
        stage.style.backgroundImage = `url("${f.images.tile}")`; stage.style.backgroundRepeat = 'repeat';
        stage.style.backgroundSize = `${Math.round(f.tile.w_cm * 9)}px ${Math.round(f.tile.h_cm * 9)}px`; stage.style.backgroundPosition = 'center';
      } else {
        img.style.display = ''; stage.style.backgroundImage = 'none';
        img.src = b.dataset.view === 'source' ? f.images.source : f.images.swatch;
      }
    });
    const aim = e => {
      const r = stage.getBoundingClientRect();
      img.style.transformOrigin = `${((e.clientX - r.left) / r.width) * 100}% ${((e.clientY - r.top) / r.height) * 100}%`;
    };
    const zoomed = () => stage.classList.contains('zoom');
    stage.addEventListener('click', e => { if (img.style.display !== 'none') { aim(e); zoom(!zoomed()); } });
    stage.addEventListener('mousemove', e => { if (zoomed()) aim(e); });
    stage.addEventListener('keydown', e => {
      if ((e.key !== 'Enter' && e.key !== ' ') || img.style.display === 'none') return;
      e.preventDefault(); img.style.transformOrigin = '50% 50%'; zoom(!zoomed());
    });
    dlg.querySelector('.close').addEventListener('click', () => dlg.close());
    dlg.querySelector('#copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast(link); }
    });
    if (sheet.open) sheet.close();
    if (!dlg.open) dlg.showModal();
    dlg.scrollTop = 0;
    document.title = `${f.code} ${f.name} · MONTLINO`;
  }
  dlg.addEventListener('close', () => {
    document.title = TITLE;
    if (history.state && history.state.detail) history.back();           // opened from the list: drop its history entry
    else if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  });
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  function route() {
    let code = location.hash.slice(1);
    try { code = decodeURIComponent(code); } catch { /* malformed link: use it as typed */ }
    if (!code) { if (dlg.open) dlg.close(); return; }
    const r = recs.find(x => x.raw === compact(code)) || recs.find(x => x.code === normCode(code));
    if (!r) { if (!document.getElementById(code)) toast(`Fabric ${code} is not in the library`); return; }
    if (!dlg.open || dlg.dataset.code !== r.f.code) openDetail(r.f);
  }
  window.addEventListener('hashchange', route);
  window.addEventListener('popstate', () => {
    clearTimeout(timer); timer = 0; typing = null;
    const next = readURL();
    if (query(next) !== drawn) { state = next; syncControls(); update(); }
    route();
  });

  // ---- start ------------------------------------------------------------------------------------------
  state = readURL();
  placeFilters(); drawView(); syncControls(); update(); route();
  // the list is drawn after the data arrives, so put the page back where it was after a reload or Back
  const spot = 'montlino-scroll';
  try {
    const was = JSON.parse(sessionStorage.getItem(spot) || 'null'), nav = performance.getEntriesByType('navigation')[0];
    if (was && nav && nav.type !== 'navigate' && was.url === location.pathname + location.search) scrollTo(0, was.y);
  } catch { /* optional */ }
  addEventListener('pagehide', () => { try { sessionStorage.setItem(spot, JSON.stringify({ url: location.pathname + location.search, y: scrollY })); } catch { /* optional */ } });
})();
