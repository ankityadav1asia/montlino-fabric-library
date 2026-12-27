/* MONTLINO virtual suit builder
 *
 * The model is a "render-pass pack" (see pipeline/build_model.py):
 *   base.jpg  – finished picture with neutral cloth
 *   maps.png  – R: jacket coverage, G: trouser coverage, B: light (128 = neutral)
 *   uv_u/v    – for every cloth pixel, where it sits on the bolt of fabric (cm, 16 bit)
 * Re-clothing is one pass over the cloth pixels:  pixel = fabric(u, v) × light, blended by coverage.
 * It runs in plain canvas 2D (no WebGL needed) in a few tens of milliseconds on a phone.
 *
 * Optional keys in model.json (the Style tab appears only when at least one offers a choice):
 *   overlays  – { key: { label, default, options: [{ id, label, src }] } }   transparent pictures laid over the suit
 *   variants  – { key: { label, default, options: [{ id, label, dir }] } }   another pack with a different cut
 *
 * The visible canvas always has exactly one pixel per screen pixel, and the cloth is woven straight at that size:
 *   whole model  – from a copy of the pack that was scaled to the screen once (fitOf), so a change costs very little
 *   zoomed in    – only the part in view, from the full-resolution fabric photo, so the weave stays crisp (weaveClose)
 * `full` is the whole model at pack size. It is used for export and saved looks, and while a finger is moving.
 */
(async function () {
  'use strict';
  const { loadDB, esc, normCode, toast, whatsappLink, siteUrl } = MONTLINO;
  const $ = s => document.querySelector(s);
  const canvas = $('#model'), ctx = canvas.getContext('2d');
  const stage = $('#stage'), loading = $('#loading');
  const idle = window.requestIdleCallback ? fn => requestIdleCallback(fn, { timeout: 2500 }) : fn => setTimeout(fn, 400);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const makeCanvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
  function fail(msg) {
    loading.hidden = false;
    loading.innerHTML = `<p>${esc(msg)}</p><button class="btn sm">Try again</button>`;
    loading.querySelector('button').addEventListener('click', () => location.reload());
  }

  const loadImg = src => new Promise((res, rej) => {
    const i = new Image(), bad = () => { clearTimeout(t); rej(new Error('Could not load ' + src)); };
    const t = setTimeout(bad, 30000);
    i.decoding = 'async'; i.onload = () => { clearTimeout(t); res(i); }; i.onerror = bad; i.src = src;
  });
  const pixelsOf = (img, w = img.naturalWidth, h = img.naturalHeight) => {
    const c = makeCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0, w, h);
    return x.getImageData(0, 0, w, h).data;
  };
  // small cache of promises: failures are forgotten (so a retry works), the oldest entries are dropped
  function cache(limit, make) {
    const m = new Map();
    return key => {
      let p = m.get(key);
      if (p) m.delete(key);
      else { p = make(key); p.catch(() => m.delete(key)); }
      m.set(key, p);
      if (m.size > limit) m.delete(m.keys().next().value);
      return p;
    };
  }

  let db, meta;
  try {
    [db, meta] = await Promise.all([loadDB(), fetch('model/model.json', { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error('Could not load the model'); return r.json(); })]);
  } catch (e) { fail(e.message + '. Check the connection. If this file was opened directly, serve the folder through a web server instead.'); return; }

  const W = meta.width, H = meta.height, PPC = meta.px_per_cm;
  const byCode = Object.fromEntries(db.fabrics.map(f => [f.code, f]));
  const isPlain = f => f.category === 'Solid';

  // ---- style options offered by the pack ------------------------------------------------------
  // one list: overlays first (in key order), then the cut of the jacket
  const STYLE = [];
  Object.entries(meta.overlays || {}).forEach(([key, g]) => STYLE.push({ key, kind: 'overlay', ...g }));
  Object.entries(meta.variants || {}).slice(0, 1).forEach(([key, g]) => STYLE.push({ key, kind: 'variant', ...g }));   // a look has one cut, so one group
  STYLE.forEach(g => {
    g.options = (g.options || []).map(o => ({ ...o, id: String(o.id) }));
    g.def = g.options.some(o => o.id === String(g.default)) ? String(g.default) : (g.options[0] || {}).id;
  });
  for (let i = STYLE.length; i--;) if (!STYLE[i].options.length) STYLE.splice(i, 1);
  // what the customer can change: drawings first, colour dots after them
  const CHOICES = STYLE.filter(g => g.options.length > 1).sort((a, b) => asDots(a) - asDots(b));
  const optOf = (g, look) => g.options.find(o => o.id === look.style[g.key]) || g.options.find(o => o.id === g.def);
  const styleWords = look => CHOICES.map(g => {
    const l = optOf(g, look).label;
    if (/^(no|none)$/i.test(l)) return 'No ' + g.label.toLowerCase();
    return new RegExp(g.label.replace(/s$/i, ''), 'i').test(l) ? l : `${l} ${g.label.toLowerCase()}`;
  });

  // ---- model packs ----------------------------------------------------------------------------
  const getPack = cache(2, async dir => {
    const [bI, mI, uI, vI] = await Promise.all(['base.jpg', 'maps.png', 'uv_u.png', 'uv_v.png'].map(n => loadImg(dir.replace(/\/$/, '') + '/' + n)));
    const baseC = makeCanvas(W, H); baseC.getContext('2d').drawImage(bI, 0, 0, W, H);
    const maps = pixelsOf(mI, W, H), up = pixelsOf(uI), vp = pixelsOf(vI), N = W * H;
    const p = {
      baseC, base: pixelsOf(bI, W, H), edges: edgesOf(bI),
      maps: mI, cov: [new Uint8Array(N), new Uint8Array(N)], any: new Uint8Array(N), light: new Uint8Array(N),
      U: new Uint16Array(N), V: new Uint16Array(N), lev: new Uint8Array(N), flags: null, lists: null, fit: null,
    };
    for (let i = 0, k = 0; i < N; i++, k += 4) {
      const j = maps[k], t = maps[k + 1];
      p.light[i] = maps[k + 2];
      if (j <= 2 && t <= 2) continue;
      if (j > 2) p.cov[0][i] = j;
      if (t > 2) p.cov[1][i] = t;
      p.any[i] = j > t ? j : t;
      p.U[i] = up[k] << 8 | up[k + 1]; p.V[i] = vp[k] << 8 | vp[k + 1];
    }
    // where the cloth turns away from the viewer it is squeezed: note which pixels need a coarser copy of the tile
    const far = 6 / PPC * meta.uv_scale, toPx = PPC / meta.uv_scale, { U, V, any, lev } = p;
    for (let y = 0; y < H - 1; y++) for (let x = 0, i = y * W; x < W - 1; x++, i++) {
      if (!any[i]) continue;
      const a = Math.hypot(U[i + 1] - U[i], V[i + 1] - V[i]), b = Math.hypot(U[i + W] - U[i], V[i + W] - V[i]);
      const s = Math.max(a < far ? a : 0, b < far ? b : 0) * toPx;
      if (s > 1.5) lev[i] = s > 3 ? 3 : s > 2.1 ? 2 : 1;                    // small steps, so the change is not seen as a line
    }
    return p;
  });
  // the studio backdrop continues past the picture: a soft one-pixel copy of its borders is stretched outwards
  function edgesOf(img) {
    const strip = (sx, sy, sw, sh, w, h) => { const c = makeCanvas(w, h), x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, sx, sy, sw, sh, 0, 0, w, h); return c; };
    const w = img.naturalWidth, h = img.naturalHeight, b = Math.max(4, w / 100 | 0);
    return { l: strip(0, 0, b, h, 1, 90), r: strip(w - b, 0, b, h, 1, 90), t: strip(0, 0, w, b, 60, 1), b: strip(0, h - b, w, b, 60, 1) };
  }
  // for painting between the pack's own pixels: which 2×2 neighbourhoods are cloth, lie on one panel, or are fully covered
  const ANY = 1, SMOOTH = 2, JACKET = 4, TROUSERS = 8;
  function flagsOf(p) {
    if (p.flags) return p.flags;
    const { U, V, any, cov: [J, T] } = p, f = new Uint8Array(W * H), far = 6 / PPC * meta.uv_scale;
    const near = (A, i) => Math.abs(A[i + 1] - A[i]) < far && Math.abs(A[i + W] - A[i]) < far && Math.abs(A[i + W + 1] - A[i]) < far * 1.5;
    for (let y = 0; y < H - 1; y++) for (let x = 0, i = y * W; x < W - 1; x++, i++) {
      if (!(any[i] | any[i + 1] | any[i + W] | any[i + W + 1])) continue;
      f[i] = ANY;
      if (any[i] && any[i + 1] && any[i + W] && any[i + W + 1] && near(U, i) && near(V, i)) f[i] |= SMOOTH;
      if ((J[i] & J[i + 1] & J[i + W] & J[i + W + 1]) === 255) f[i] |= JACKET;
      else if ((T[i] & T[i + 1] & T[i + W] & T[i + W + 1]) === 255) f[i] |= TROUSERS;
    }
    return p.flags = f;
  }
  // place on the bolt (cm) at model pixel q + (fx, fy). Along a panel edge the neighbours belong to different pieces of cloth:
  // there the nearest piece is continued instead of mixing the two. Returns false where there is no cloth.
  const place = [0, 0];
  function placeAt(p, f, q, fx, fy) {
    const { U, V, any } = p, q1 = q + 1, q2 = q + W, q3 = q2 + 1, w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01;
    let u, v;
    if (f & SMOOTH) { u = U[q] * w00 + U[q1] * w10 + U[q2] * w01 + U[q3] * w11; v = V[q] * w00 + V[q1] * w10 + V[q2] * w01 + V[q3] * w11; }
    else {
      let b = q, m = any[q] * w00, dx = fx, dy = fy, t;
      if ((t = any[q1] * w10) > m) { m = t; b = q1; dx = fx - 1; dy = fy; }
      if ((t = any[q2] * w01) > m) { m = t; b = q2; dx = fx; dy = fy - 1; }
      if ((t = any[q3] * w11) > m) { m = t; b = q3; dx = fx - 1; dy = fy - 1; }
      if (!m) return false;
      u = U[b] + slope(any, U, b, 1) * dx + slope(any, U, b, W) * dy; v = V[b] + slope(any, V, b, 1) * dx + slope(any, V, b, W) * dy;
    }
    place[0] = u / meta.uv_scale - meta.uv_offset_cm; place[1] = v / meta.uv_scale - meta.uv_offset_cm;
    return true;
  }
  const FAR = 6 / PPC * meta.uv_scale;                                       // a jump this large between neighbours is a seam
  const slope = (any, A, i, s) => { const f = A[i + s] - A[i], b = A[i] - A[i - s]; return any[i + s] && Math.abs(f) < FAR ? f : any[i - s] && Math.abs(b) < FAR ? b : 0; };

  const COARSER = [1, .71, .5, .35];                                         // sharpness of the tile copies used where cloth is squeezed
  // compact pixel lists per garment and tile level, so a repaint only touches cloth pixels
  function compile(N, cov, light, lev, locate) {
    return cov.map(c => {
      const n = COARSER.map(() => 0);
      for (let i = 0; i < N; i++) if (c[i]) n[lev[i]]++;
      const lists = n.map(k => ({ n: 0, idx: new Uint32Array(k), a: new Float32Array(k), l: new Float32Array(k), u: new Float32Array(k), v: new Float32Array(k) }));
      for (let i = 0; i < N; i++) {
        if (!c[i] || !locate(i)) continue;
        const g = lists[lev[i]], k = g.n++;
        g.idx[k] = i; g.a[k] = c[i] / 255; g.l[k] = light[i] / meta.light_neutral; g.u[k] = place[0]; g.v[k] = place[1];
      }
      return lists;
    });
  }
  const listsOf = p => p.lists || (p.lists = compile(W * H, p.cov, p.light, p.lev, i => { place[0] = p.U[i] / meta.uv_scale - meta.uv_offset_cm; place[1] = p.V[i] / meta.uv_scale - meta.uv_offset_cm; return true; }));
  // the pack at the size of the picture on this screen (w × h pixels), made once per size
  function fitOf(p, w, h) {
    if (p.fit && p.fit.w === w && p.fit.h === h) return p.fit;
    const c = makeCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true }), N = w * h; x.imageSmoothingQuality = 'high';
    const scaled = img => { x.drawImage(img, 0, 0, w, h); return x.getImageData(0, 0, w, h); };
    const base = scaled(p.baseC).data, maps = scaled(p.maps).data, f = flagsOf(p);
    const cov = [new Uint8Array(N), new Uint8Array(N)], light = new Uint8Array(N), lev = new Uint8Array(N);
    const src = i => { const x = clamp((i % w + .5) * W / w - .5, 0, W - 1.001), y = clamp(((i / w | 0) + .5) * H / h - .5, 0, H - 1.001); return [(y | 0) * W + (x | 0), x % 1, y % 1]; };
    for (let i = 0, k = 0; i < N; i++, k += 4) {
      const j = maps[k], t = maps[k + 1]; if (j <= 2 && t <= 2) continue;
      cov[0][i] = j > 2 ? j : 0; cov[1][i] = t > 2 ? t : 0; light[i] = maps[k + 2]; lev[i] = p.lev[src(i)[0]];
    }
    const lists = compile(N, cov, light, lev, i => { const [q, fx, fy] = src(i); return f[q] ? placeAt(p, f[q], q, fx, fy) : false; });
    return p.fit = { w, h, base, lists, out: new ImageData(w, h) };
  }

  // ---- fabric tiles ---------------------------------------------------------------------------
  // Periodic Lanczos resize. The result repeats without a seam and does not depend on the browser's own scaler.
  function shrink(src, sw, sh, w, h) {
    if (w === sw && h === sh) return { w, h, data: src };
    const taps = (n, m) => {
      const r = n / m, sup = 2 * Math.max(1, r), k = Math.ceil(sup * 2) + 1, idx = new Int32Array(m * k), wt = new Float32Array(m * k);
      for (let i = 0; i < m; i++) {
        const c = (i + .5) * r - .5, a = Math.ceil(c - sup); let sum = 0;
        for (let t = 0; t < k; t++) {
          const d = Math.abs(a + t - c) / Math.max(1, r), pd = Math.PI * d;
          const q = d < 1e-6 ? 1 : d >= 2 ? 0 : 2 * Math.sin(pd) * Math.sin(pd / 2) / (pd * pd);
          idx[i * k + t] = ((a + t) % n + n) % n; wt[i * k + t] = q; sum += q;
        }
        for (let t = 0; t < k; t++) wt[i * k + t] /= sum;
      }
      return { k, idx, wt };
    };
    const X = taps(sw, w), Y = taps(sh, h), kx = X.k, ix = X.idx, wx = X.wt, ky = Y.k, iy = Y.idx, wy = Y.wt;
    const mid = new Float32Array(w * sh * 3), data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0, o = 0; y < sh; y++) {
      const row = y * sw;
      for (let x = 0, q = 0; x < w; x++, o += 3) {
        let r = 0, g = 0, b = 0;
        for (const e = q + kx; q < e; q++) { const s = (row + ix[q]) << 2, m = wx[q]; r += src[s] * m; g += src[s + 1] * m; b += src[s + 2] * m; }
        mid[o] = r; mid[o + 1] = g; mid[o + 2] = b;
      }
    }
    const line = new Float32Array(w * 3);
    for (let y = 0, o = 0; y < h; y++) {                                    // row by row: the cache likes it better than column by column
      line.fill(0);
      for (let t = 0, q = y * ky; t < ky; t++, q++) { const m = wy[q]; if (m) for (let x = 0, s = iy[q] * w * 3, n = w * 3; x < n; x++, s++) line[x] += mid[s] * m; }
      for (let x = 0; x < line.length; x += 3, o += 4) { data[o] = line[x]; data[o + 1] = line[x + 1]; data[o + 2] = line[x + 2]; data[o + 3] = 255; }
    }
    return { w, h, data };
  }
  const getTile = cache(48, async code => {
    const f = byCode[code], img = await loadImg(f.images.tile), sw = img.naturalWidth, sh = img.naturalHeight, levels = new Map();
    const tile = {
      wcm: f.tile.w_cm, hcm: f.tile.h_cm,
      // the tile at a given sharpness (pixels per cm), never above what was photographed
      at(density) {
        const w = clamp(Math.round(f.tile.w_cm * density), 4, sw), h = clamp(Math.round(f.tile.h_cm * density), 4, sh);
        if (!levels.has(w)) {
          if (levels.size > 9) levels.delete(levels.keys().next().value);
          levels.set(w, shrink(pixelsOf(img), sw, sh, w, h));
        }
        return levels.get(w);
      },
    };
    tile.at(screenDensity());                                                  // ready for the usual view
    return tile;
  });
  const getOverlay = cache(16, src => loadImg(src));

  // ---- painting -------------------------------------------------------------------------------
  const full = makeCanvas(W, H), fctx = full.getContext('2d'), out = new ImageData(W, H);
  let fullKey = '';

  function weave(px, g, tile, t) {
    const { w, h, data } = t, { n, idx, a: A, l: L, u: U, v: V } = g;
    const iu = 1 / tile.wcm, iv = 1 / tile.hcm;
    for (let k = 0; k < n; k++) {
      let x = U[k] * iu + 4096, y = V[k] * iv + 4096;                    // + 4096 repeats keeps it positive
      x = (x - (x | 0)) * w - .5; y = (y - (y | 0)) * h - .5;
      if (x < 0) x += w; if (y < 0) y += h;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      const r0 = y0 * w, r1 = y0 + 1 === h ? 0 : r0 + w, x1 = x0 + 1 === w ? 0 : x0 + 1;
      const p00 = (r0 + x0) << 2, p10 = (r0 + x1) << 2, p01 = (r1 + x0) << 2, p11 = (r1 + x1) << 2;
      const w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01;
      const a = A[k], l = L[k] * a, inv = 1 - a, o = idx[k] << 2;
      px[o] = px[o] * inv + (data[p00] * w00 + data[p10] * w10 + data[p01] * w01 + data[p11] * w11) * l;
      px[o + 1] = px[o + 1] * inv + (data[p00 + 1] * w00 + data[p10 + 1] * w10 + data[p01 + 1] * w01 + data[p11 + 1] * w11) * l;
      px[o + 2] = px[o + 2] * inv + (data[p00 + 2] * w00 + data[p10 + 2] * w10 + data[p01 + 2] * w01 + data[p11 + 2] * w11) * l;
    }
  }
  function dress(px, base, lists, kit, density) {
    px.set(base);
    [[1, kit.trousers], [0, kit.jacket]].forEach(([g, tile]) => lists[g].forEach((list, i) => list.n && weave(px, list, tile, tile.at(density * COARSER[i]))));
  }
  function paintFull(kit) {
    if (fullKey === kit.key) return;
    dress(out.data, kit.pack.base, listsOf(kit.pack), kit, PPC);
    fctx.putImageData(out, 0, 0);
    kit.overlays.forEach(o => fctx.drawImage(o, 0, 0, W, H));
    fullKey = kit.key;
  }

  // the same cloth, woven straight at screen resolution for the part of the picture that is in view.
  // A job is prepared once and worked off in bands of rows, so a slow phone stays responsive meanwhile.
  const layers = {};                                                       // one reusable picture for the crisp pass, one for the quick one
  function closeJob(kit, name, S, ox, oy, w, h, density) {
    let c = layers[name];
    if (!c || c.w !== w || c.h !== h) { const cv = makeCanvas(w, h); c = layers[name] = { w, h, c: cv, x: cv.getContext('2d'), d: new ImageData(w, h) }; }
    c.d.data.fill(0);
    const i0 = Math.max(0, Math.ceil(ox)), i1 = Math.min(w, Math.floor(ox + W * S)), X0 = new Int32Array(w), FX = new Float32Array(w);
    for (let i = i0; i < i1; i++) { const x = clamp((i + .5 - ox) / S - .5, 0, W - 1.001); X0[i] = x | 0; FX[i] = x - X0[i]; }
    const tiles = [kit.jacket, kit.trousers].map(t => ({ iu: 1 / t.wcm, iv: 1 / t.hcm, lv: [], at(k) { return this.lv[k] || (this.lv[k] = t.at(density * COARSER[k])); } }));
    return { p: kit.pack, layer: c, S, oy, w, i0, i1, X0, FX, tiles, j: Math.max(0, Math.ceil(oy)), end: Math.min(h, Math.floor(oy + H * S)) };
  }
  function weaveClose(job, rows) {
    const { p, S, oy, w, i0, i1, X0, FX, tiles } = job, px = job.layer.d.data;
    const { U, V, light, lev, cov: [J, T] } = p, flags = flagsOf(p), ln = 1 / meta.light_neutral, us = 1 / meta.uv_scale, uo = meta.uv_offset_cm;
    let kind = -1, tw = 0, th = 0, d = null, ku = 0, kv = 0, cu = 0, cv = 0;
    const m0 = i1 > i0 ? X0[i0] : 0, m1 = i1 > i0 ? X0[i1 - 1] + 1 : -1, ur = new Float64Array(W + 1), vr = new Float64Array(W + 1), lr = new Float64Array(W + 1);
    const rgb = [0, 0, 0];
    const pick = (g, u, v, lv) => {
      const t = g.at(lv), tw = t.w, th = t.h, d = t.data;
      let x = u * g.iu + 4096, y = v * g.iv + 4096;
      x = (x - (x | 0)) * tw - .5; y = (y - (y | 0)) * th - .5; if (x < 0) x += tw; if (y < 0) y += th;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, r0 = y0 * tw, r1 = y0 + 1 === th ? 0 : r0 + tw, x1 = x0 + 1 === tw ? 0 : x0 + 1;
      const a = (r0 + x0) << 2, b = (r0 + x1) << 2, c = (r1 + x0) << 2, e = (r1 + x1) << 2, w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01;
      rgb[0] = d[a] * w00 + d[b] * w10 + d[c] * w01 + d[e] * w11;
      rgb[1] = d[a + 1] * w00 + d[b + 1] * w10 + d[c + 1] * w01 + d[e + 1] * w11;
      rgb[2] = d[a + 2] * w00 + d[b + 2] * w10 + d[c + 2] * w01 + d[e + 2] * w11;
    };
    const stop = Math.min(job.end, job.j + rows);
    for (let j = job.j; j < stop; j++) {
      const y = clamp((j + .5 - oy) / S - .5, 0, H - 1.001), y0 = y | 0, fy = y - y0, row = y0 * W;
      for (let x = m0, q = row + m0; x <= m1; x++, q++) {                   // blend the two model rows once, then only sideways per pixel
        ur[x] = U[q] + (U[q + W] - U[q]) * fy; vr[x] = V[q] + (V[q + W] - V[q]) * fy; lr[x] = (light[q] + (light[q + W] - light[q]) * fy) * ln;
      }
      for (let i = i0, o = (j * w + i0) << 2; i < i1; i++, o += 4) {
        const xm = X0[i], q = row + xm, f = flags[q];
        if (!f) continue;
        const fx = FX[i], l = lr[xm] + (lr[xm + 1] - lr[xm]) * fx;
        if (f & SMOOTH && f > 3) {                                          // inside a piece of cloth: nearly every pixel, so written out in full
          const now = f & JACKET | lev[q];
          if (now !== kind) { kind = now; const g = tiles[f & JACKET ? 0 : 1], t = g.at(lev[q]); tw = t.w; th = t.h; d = t.data; ku = g.iu * us; kv = g.iv * us; cu = 4096 - uo * g.iu; cv = 4096 - uo * g.iv; }
          let x = (ur[xm] + (ur[xm + 1] - ur[xm]) * fx) * ku + cu, y = (vr[xm] + (vr[xm + 1] - vr[xm]) * fx) * kv + cv;
          x = (x - (x | 0)) * tw - .5; y = (y - (y | 0)) * th - .5; if (x < 0) x += tw; if (y < 0) y += th;
          const x0 = x | 0, y1 = y | 0, gx = x - x0, gy = y - y1, r0 = y1 * tw, r1 = y1 + 1 === th ? 0 : r0 + tw, x1 = x0 + 1 === tw ? 0 : x0 + 1;
          const a = (r0 + x0) << 2, b = (r0 + x1) << 2, c = (r1 + x0) << 2, e = (r1 + x1) << 2, v11 = gx * gy * l, v10 = gx * l - v11, v01 = gy * l - v11, v00 = l - v10 - v01 - v11;
          px[o] = d[a] * v00 + d[b] * v10 + d[c] * v01 + d[e] * v11;
          px[o + 1] = d[a + 1] * v00 + d[b + 1] * v10 + d[c + 1] * v01 + d[e + 1] * v11;
          px[o + 2] = d[a + 2] * v00 + d[b + 2] * v10 + d[c + 2] * v01 + d[e + 2] * v11;
          px[o + 3] = 255;
          continue;
        }
        if (!placeAt(p, f, q, fx, fy)) continue;
        const u = place[0], v = place[1];
        if (f & JACKET || f & TROUSERS) {
          pick(tiles[f & JACKET ? 0 : 1], u, v, lev[q]);
          px[o] = rgb[0] * l; px[o + 1] = rgb[1] * l; px[o + 2] = rgb[2] * l; px[o + 3] = 255;
          continue;
        }
        const w11 = fx * fy, w10 = fx - w11, w01 = fy - w11, w00 = 1 - fx - w01, q1 = q + 1, q2 = q + W, q3 = q2 + 1;
        const aj = (J[q] * w00 + J[q1] * w10 + J[q2] * w01 + J[q3] * w11) / 255, at = (T[q] * w00 + T[q1] * w10 + T[q2] * w01 + T[q3] * w11) / 255 * (1 - aj), a = aj + at;
        if (a < .004) continue;
        let r = 0, g = 0, b = 0;
        if (at > 0) { pick(tiles[1], u, v, lev[q]); r = rgb[0] * at; g = rgb[1] * at; b = rgb[2] * at; }
        if (aj > 0) { pick(tiles[0], u, v, lev[q]); r += rgb[0] * aj; g += rgb[1] * aj; b += rgb[2] * aj; }
        px[o] = r * l / a; px[o + 1] = g * l / a; px[o + 2] = b * l / a; px[o + 3] = a * 255;
      }
    }
    job.j = stop;
    if (stop >= job.end) job.layer.x.putImageData(job.layer.d, 0, 0);
    return stop < job.end;                                                 // more to do?
  }

  // ---- the visible picture: fit, zoom, pan ------------------------------------------------------
  const view = { z: 1, cx: W / 2, cy: H / 2, w: 0, h: 0, dpr: 1 };        // zoom and the model pixel at the centre of the stage
  let kitNow = null, drawn = null, settle = 0, frame = 0, crisp = 0;
  let closeMs = 61;                                                        // how long the crisp pass took last time; start careful
  const later = fn => { const c = new MessageChannel(); c.port1.onmessage = fn; c.port2.postMessage(0); };
  const small = new Map();                                                 // overlays at the size of the picture on this screen
  function sized(img, w, h) {
    let c = small.get(img);
    if (!c || c.width !== w || c.height !== h) { c = makeCanvas(w, h); const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, w, h); small.set(img, c); if (small.size > 24) small.delete(small.keys().next().value); }
    return c;
  }
  const fitScale = () => Math.min(view.w / W, view.h / H);                 // css pixels per model pixel
  const screenScale = () => fitScale() * view.dpr;                         // screen pixels per model pixel, whole model in view
  const screenDensity = () => PPC * Math.min(1, (screenScale() || 1) * 1.2);   // a touch finer than the screen makes up for the softness of sampling
  const maxZoom = () => clamp(3 / screenScale(), 3, 8);          // stop where the photograph has no more to show
  function limit() {
    view.z = clamp(view.z, 1, maxZoom());
    const s = fitScale() * view.z, hw = view.w / 2 / s, hh = view.h / 2 / s;
    view.cx = hw * 2 >= W ? W / 2 : clamp(view.cx, hw, W - hw);
    view.cy = hh * 2 >= H ? H / 2 : clamp(view.cy, hh, H - hh);
  }
  function drawView(sharp, changed) {
    if (!kitNow || !view.w) return;
    limit();
    const zoomed = view.z > 1.01, S = screenScale() * view.z, w = canvas.width, h = canvas.height, { pack, overlays } = kitNow;
    let pw = W * S, ph = H * S, ox = w / 2 - view.cx * S, oy = h / 2 - view.cy * S;
    if (!zoomed) { pw = Math.round(pw); ph = Math.round(ph); ox = Math.round((w - pw) / 2); oy = Math.round((h - ph) / 2); }   // whole pixels: nothing is resampled
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'low';
    const e = pack.edges, still = sharp && !zoomed && S <= 1.02 && drawn === pack;      // same picture area as last time: the backdrop is already there
    drawn = sharp && !zoomed ? pack : null;
    if (!still && oy > 0) { ctx.drawImage(e.t, 0, 0, w, oy + 1); ctx.drawImage(e.b, 0, oy + ph - 1, w, h - oy - ph + 1); }
    if (!still && ox > 0) { ctx.drawImage(e.l, 0, oy, ox + 1, ph); ctx.drawImage(e.r, ox + pw - 1, oy, w - ox - pw + 1, ph); }
    crisp++;                                                                // whatever was being worked out is out of date
    if (sharp && S > 1.02) {
      const lay = layer => { ctx.imageSmoothingQuality = 'low'; ctx.drawImage(pack.baseC, ox, oy, pw, ph); ctx.drawImage(layer, 0, 0, w, h); overlays.forEach(o => ctx.drawImage(o, ox, oy, pw, ph)); };
      if (changed && closeMs > 60) {                                        // slow device, new cloth: a softer version first
        const quick = closeJob(kitNow, 'quick', S / 2, ox / 2, oy / 2, w >> 1, h >> 1, screenDensity());
        weaveClose(quick, h); lay(quick.layer.c);
      }
      const mine = crisp, kit = kitNow, job = () => closeJob(kit, 'crisp', S, ox, oy, w, h, PPC * Math.pow(2, Math.floor(Math.log2(S) * 4) / 4));   // quarter-octave steps so nearby zooms share a tile; never finer than the screen (moire)
      if (closeMs <= 60) { const t0 = performance.now(), all = job(); weaveClose(all, h); lay(all.layer.c); closeMs = performance.now() - t0; }
      else {
        let all = null, spent = 0;
        const slice = () => {
          if (mine !== crisp) return;
          const t0 = performance.now(); all = all || job();
          const more = weaveClose(all, Math.ceil(h * clamp(25 / closeMs, .04, 1)));
          spent += performance.now() - t0;
          if (more) later(slice); else { closeMs = spent; lay(all.layer.c); }
        };
        requestAnimationFrame(() => later(slice));
      }
    } else if (sharp && !zoomed) {
      const fit = fitOf(pack, pw, ph);
      dress(fit.out.data, fit.base, fit.lists, kitNow, screenDensity());
      ctx.putImageData(fit.out, ox, oy);
      overlays.forEach(o => ctx.drawImage(sized(o, pw, ph), ox, oy));
    } else { paintFull(kitNow); if (sharp) ctx.imageSmoothingQuality = 'high'; ctx.drawImage(full, ox, oy, pw, ph); }
    if (stage.classList.contains('zoomed') !== zoomed) {
      stage.classList.toggle('zoomed', zoomed);
      $('#zoom-label').textContent = zoomed ? 'Whole' : 'Zoom';
      $('#zoom').title = zoomed ? 'Show the whole model' : 'Zoom in on the cloth';
    }
  }
  // while moving: cheap frames from the finished picture; once the hand rests: the crisp one
  function moved() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; drawView(false); });
    clearTimeout(settle); settle = setTimeout(() => { cancelAnimationFrame(frame); frame = 0; drawView(true); }, 130);
  }
  function zoomAt(z, px, py) {                                              // keep the point under the finger where it is
    const s0 = fitScale() * view.z, mx = view.cx + (px - view.w / 2) / s0, my = view.cy + (py - view.h / 2) / s0;
    view.z = clamp(z, 1, maxZoom());
    const s = fitScale() * view.z;
    view.cx = mx - (px - view.w / 2) / s; view.cy = my - (py - view.h / 2) / s;
    limit(); moved();
  }
  function glide(z, px, py) {
    const from = view.z, t0 = performance.now(), ms = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;
    const step = now => { const t = ms ? clamp((now - t0) / ms, 0, 1) : 1, k = 1 - (1 - t) ** 3; zoomAt(from * Math.pow(z / from, k), px, py); if (t < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  const local = e => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const toggleZoom = (x, y) => view.z > 1.01 ? glide(1, x, y) : glide(Math.min(2.6, maxZoom()), x, y);
  $('#zoom').addEventListener('click', () => toggleZoom(view.w / 2, view.h * .36));       // chest height: lapels and front of the jacket

  const fingers = new Map(); let pinch = null, lastTap = null, travelled = 0;
  stage.addEventListener('pointerdown', e => {
    if (e.target.closest('button') || e.button > 0) return;
    fingers.set(e.pointerId, local(e)); travelled = 0;
    if (fingers.size === 2) { const [a, b] = [...fingers.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, z: view.z }; lastTap = null; }
    if (view.z > 1.01 || fingers.size === 2) [...fingers.keys()].forEach(id => { try { stage.setPointerCapture(id); } catch { } });
  });
  stage.addEventListener('pointermove', e => {
    const was = fingers.get(e.pointerId); if (!was) return;
    const p = local(e); fingers.set(e.pointerId, p); travelled += Math.hypot(p[0] - was[0], p[1] - was[1]);
    const s = fitScale() * view.z, share = 1 / fingers.size;
    if (view.z > 1.001) { view.cx -= (p[0] - was[0]) * share / s; view.cy -= (p[1] - was[1]) * share / s; }
    if (fingers.size === 2 && pinch) {
      const [a, b] = [...fingers.values()];
      zoomAt(pinch.z * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    } else if (view.z > 1.001) { limit(); moved(); }
  });
  ['pointerup', 'pointercancel'].forEach(ev => stage.addEventListener(ev, e => {
    if (!fingers.delete(e.pointerId)) return;
    if (pinch) { if (!fingers.size) pinch = null; lastTap = null; return; }
    if (ev === 'pointercancel' || travelled > 10) { lastTap = null; return; }
    const [x, y] = local(e), now = performance.now();                       // double tap or double click: closer / whole model
    if (lastTap && now - lastTap.t < 350 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) { lastTap = null; toggleZoom(x, y); } else lastTap = { x, y, t: now };
  }));
  stage.addEventListener('wheel', e => { e.preventDefault(); const [x, y] = local(e); zoomAt(view.z * Math.exp(-clamp(e.deltaY * (e.deltaMode ? 30 : 1), -240, 240) * (e.ctrlKey ? .01 : .0022)), x, y); }, { passive: false });
  // two fingers – or one, when zoomed in – belong to the picture, not to the page (and must not start a fling that swallows the next tap)
  ['touchstart', 'touchmove'].forEach(ev => stage.addEventListener(ev, e => { if ((e.touches.length > 1 || (ev === 'touchmove' && view.z > 1.01)) && e.cancelable) e.preventDefault(); }, { passive: false }));
  stage.addEventListener('gesturestart', e => e.preventDefault());
  stage.addEventListener('keydown', e => {
    if (e.target !== stage || e.ctrlKey || e.metaKey) return;
    const go = { '+': () => zoomAt(view.z * 1.3, view.w / 2, view.h / 2), '-': () => zoomAt(view.z / 1.3, view.w / 2, view.h / 2), '0': () => glide(1, view.w / 2, view.h / 2) };
    go['='] = go['+'];
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (go[e.key]) go[e.key]();
    else if (d && view.z > 1.01) { const s = 60 / (fitScale() * view.z); view.cx += d[0] * s; view.cy += d[1] * s; limit(); moved(); }
    else return;
    e.preventDefault();
  });
  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight; if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(3.2e6 / (w * h)));      // never more than 3.2 million pixels
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    Object.assign(view, { w, h, dpr });
    if (canvas.width === cw && canvas.height === ch) return;
    canvas.width = cw; canvas.height = ch; drawn = null;
    drawView(true);
  }

  // ---- the look: what is chosen, what is on screen, and how we got here ---------------------------
  const params = new URLSearchParams(location.search);
  const find = code => code && db.fabrics.find(f => normCode(f.code) === normCode(code));
  const firstWhere = fn => db.fabrics.find(fn) || db.fabrics[0];
  const unknown = ['jacket', 'trousers'].filter(k => params.get(k) && !find(params.get(k))).map(k => params.get(k));
  const keyOf = l => [l.jacket, l.trousers, ...STYLE.map(g => l.style[g.key])].join('|');
  const cleanStyle = s => Object.fromEntries(STYLE.map(g => [g.key, g.options.some(o => o.id === String((s || {})[g.key])) ? String(s[g.key]) : g.def]));
  let want = {                                                              // the latest choice, possibly still loading
    jacket: (find(params.get('jacket')) || firstWhere(f => f.category === 'Windowpane' && f.colour_family === 'Blue')).code,
    trousers: (find(params.get('trousers')) || firstWhere(f => isPlain(f) && f.colour_family === 'Grey')).code,
    style: cleanStyle(Object.fromEntries(params)),
  };
  let shown = null;                                                         // what the customer sees
  const ui = { part: params.get('trousers') && !params.get('jacket') ? 'trousers' : 'jacket', view: 'fabric', kind: 'All', family: '', collection: '', q: '', suit: false };
  const past = { list: [], i: -1 };
  let turn = 0;

  async function gather(look) {
    const jobs = { jacket: getTile(look.jacket), trousers: getTile(look.trousers) }, got = {}, bad = [];
    const cut = STYLE.find(g => g.kind === 'variant');
    jobs[cut ? cut.key : 'pack'] = getPack(cut ? optOf(cut, look).dir || 'model' : 'model');
    const layers = STYLE.filter(g => g.kind === 'overlay');
    layers.forEach(g => { const src = optOf(g, look).src; if (src) jobs[g.key] = getOverlay(src); });      // an option without a picture means "none"
    await Promise.all(Object.entries(jobs).map(([k, p]) => p.then(v => { got[k] = v; }, () => bad.push(k))));
    if (bad.length) throw Object.assign(new Error('missing'), { bad });
    return { key: keyOf(look), jacket: got.jacket, trousers: got.trousers, pack: got[cut ? cut.key : 'pack'], overlays: layers.map(g => got[g.key]).filter(Boolean) };
  }
  function paint(kit) {
    const t0 = performance.now();
    kitNow = kit; drawView(true, true);
    canvas.dataset.ms = Math.round(performance.now() - t0);
  }
  /** Shows `next` as soon as everything it needs is there. If something cannot be loaded, the previous look stays. */
  async function apply(next, record = true) {
    const mine = ++turn; want = next; syncUI();
    const slow = setTimeout(() => stage.classList.add('busy'), 160);
    let kit = null, bad = [];
    try { kit = await gather(next); } catch (e) { bad = e.bad || ['pack']; }
    clearTimeout(slow);
    if (mine !== turn) return false;                                        // a newer choice has taken over
    stage.classList.remove('busy');
    if (!kit) {
      const what = bad.map(k => k === 'jacket' || k === 'trousers' ? next[k] : (STYLE.find(g => g.key === k) || { label: 'Model' }).label).join(' and ');
      if (!shown) { fail(`${what} could not be loaded. Check the connection.`); return false; }
      toast(`${what} could not be loaded – keeping the previous look`);
      const back = { ...next, style: { ...next.style } };
      bad.forEach(k => { if (k in back) back[k] = shown[k]; else if (k in back.style) back.style[k] = shown.style[k]; });
      if (keyOf(back) === keyOf(shown)) { want = shown; ui.suit = false; syncUI(); return false; }
      return apply(back, record);
    }
    paint(kit);
    shown = next; loading.hidden = true;
    canvas.dataset.jacket = next.jacket; canvas.dataset.trousers = next.trousers;
    if (record && !(past.list[past.i] && keyOf(past.list[past.i]) === kit.key)) {
      past.list.length = past.i + 1; past.list.push(next);
      if (past.list.length > 60) past.list.shift();
      past.i = past.list.length - 1;
    }
    history.replaceState(null, '', location.pathname + '?' + lookQuery(next));
    $('#live').textContent = describe(next);
    canvas.setAttribute('aria-label', 'Model wearing ' + describe(next));
    syncUI();
    return true;
  }
  const lookQuery = l => new URLSearchParams({ jacket: l.jacket, trousers: l.trousers, ...Object.fromEntries(CHOICES.map(g => [g.key, l.style[g.key]])) }).toString();
  const describe = l => `jacket ${l.jacket} ${byCode[l.jacket].name}, trousers ${l.trousers} ${byCode[l.trousers].name}` + (CHOICES.length ? ', ' + styleWords(l).join(', ') : '');

  async function step(d) {
    const to = past.list[past.i + d], from = past.i; if (!to) return;
    past.i += d; ui.suit = ui.suit && to.jacket === to.trousers;
    if (!await apply(to, false) && keyOf(want) === keyOf(shown)) { past.i = from; syncUI(); }
  }
  $('#undo').addEventListener('click', () => step(-1));
  $('#redo').addEventListener('click', () => step(1));
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.target.matches('input')) return;
    const k = e.key.toLowerCase(), d = k === 'y' || (k === 'z' && e.shiftKey) ? 1 : k === 'z' ? -1 : 0;
    if (d) { e.preventDefault(); step(d); }
  });

  // press and hold: the look before this one
  const cmp = $('#compare'), tag = $('#before-tag'); let holding = false, since = 0;
  async function hold(on) {
    if (on === holding) return;
    const prev = past.list[past.i - 1]; if (on && !prev) return;
    if (on) since = Date.now(); else if (Date.now() - since < 300) toast('Press and hold to compare with the look before');
    holding = on; cmp.classList.toggle('on', on); tag.hidden = !on;
    if (on) tag.innerHTML = `<b>Before</b> ${esc(prev.jacket)} · ${esc(prev.trousers)}`;
    try { const kit = await gather(on ? prev : shown); if (holding === on) paint(kit); } catch { hold(false); }
  }
  cmp.addEventListener('pointerdown', e => { if (e.button > 0) return; try { cmp.setPointerCapture(e.pointerId); } catch { } hold(true); });
  ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'].forEach(ev => cmp.addEventListener(ev, () => hold(false)));
  cmp.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!e.repeat) hold(true); } });
  cmp.addEventListener('keyup', () => hold(false));
  cmp.addEventListener('contextmenu', e => e.preventDefault());

  // ---- fabric picker --------------------------------------------------------------------------------
  const sw = $('#swatches'), pq = $('#pq');
  const text = new Map(db.fabrics.map(f => [f, [f.code, f.name, f.colour_family, f.weave, isPlain(f) ? 'plain solid' : 'patterned ' + f.category, f.composition].join(' ').toLowerCase()]));
  const uniq = key => [...new Set(db.fabrics.map(f => f[key]).filter(Boolean))];
  const families = uniq('colour_family').sort();
  const famColour = Object.fromEntries(families.map(c => [c, (db.fabrics.find(f => f.colour_family === c && isPlain(f)) || db.fabrics.find(f => f.colour_family === c)).palette?.[0] || '#999']));
  const passes = (f, skip) => (skip === 'kind' || ui.kind === 'All' || (ui.kind === 'Plain') === isPlain(f))
    && (skip === 'family' || !ui.family || f.colour_family === ui.family) && (!ui.collection || f.collection === ui.collection)
    && ui.q.toLowerCase().split(/\s+/).filter(Boolean).every(t => text.get(f).includes(t) || (normCode(t) && normCode(f.code).includes(normCode(t))));

  function drawFilters() {
    const n = (skip, fn) => db.fabrics.filter(f => passes(f, skip) && fn(f)).length;
    const plain = n('kind', isPlain), patterned = n('kind', f => !isPlain(f)), clean = ui.kind === 'All' && !ui.family && !ui.collection;
    let h = [['All', plain + patterned], ['Plain', plain], ['Patterned', patterned]].map(([k, c]) => `<button class="chip" data-kind="${k}" aria-pressed="${k === 'All' ? clean : ui.kind === k}">${k}<span class="n">${k === 'All' && !clean ? '' : c}</span></button>`).join('') + '<span class="sep"></span>';
    h += families.map(c => { const k = n('family', f => f.colour_family === c); return `<button class="chip fam" data-family="${esc(c)}" aria-pressed="${ui.family === c}" ${k || ui.family === c ? '' : 'disabled'}><i style="background:${esc(famColour[c])}"></i>${esc(c)}<span class="n">${k}</span></button>`; }).join('');
    if (db.collections.length > 1) h += '<span class="sep"></span>' + db.collections.map(c => `<button class="chip" data-collection="${esc(c.id)}" title="${esc(c.name)}" aria-pressed="${ui.collection === c.id}">${esc(c.id)}</button>`).join('');
    const box = $('#pfilters'), x = box.scrollLeft, had = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset : null;
    box.innerHTML = h; box.scrollLeft = x;
    if (had) { const [k, v] = Object.entries(had)[0]; [...box.querySelectorAll(`[data-${k}]`)].find(b => b.dataset[k] === v)?.focus({ preventScroll: true }); }
  }
  function drawList() {
    const list = db.fabrics.filter(f => passes(f));
    $('#count').textContent = `${list.length} of ${db.fabrics.length} fabrics`;
    sw.innerHTML = list.length ? list.map(f => `<button class="sw" data-code="${esc(f.code)}" title="${esc(f.code + ' · ' + f.name)}"><span class="im"><img src="${esc(f.images.thumb)}" alt="" width="120" height="120" loading="lazy" decoding="async"></span><span class="c">${esc(f.code)}</span><span class="n">${esc(f.name)}</span></button>`).join('')
      : `<p class="none">No fabric matches. Try a code such as <b>${esc(db.fabrics[0].code)}</b>.<br><button class="btn ghost sm" id="clear-filters">Show all fabrics</button></p>`;
    markList(); watchList();
  }
  function markList() {
    const other = ui.part === 'jacket' ? 'trousers' : 'jacket';
    sw.querySelectorAll('.sw').forEach(b => {
      b.setAttribute('aria-pressed', b.dataset.code === want[ui.part]);
      const o = !ui.suit && b.dataset.code === want[other]; if (o) b.dataset.on = other; else delete b.dataset.on;
    });
  }
  function filter(change) { Object.assign(ui, change); drawFilters(); drawList(); if (sw.scrollTop) sw.scrollTop = 0; }

  function syncUI() {
    ['jacket', 'trousers'].forEach(p => {
      const f = byCode[want[p]], b = $('#tab-' + p);
      $('#cur-' + p).innerHTML = `${esc(f.code)} <span>${esc(f.name)}</span>`;
      $('#th-' + p).style.backgroundImage = `url("${encodeURI(f.images.thumb)}")`;
      b.setAttribute('aria-pressed', ui.view === 'fabric' && ui.part === p);
    });
    const f = byCode[want[ui.part]];
    $('#detail').href = 'index.html#' + encodeURIComponent(f.code);
    $('#detail').innerHTML = `<span><b>${esc(f.name)}</b><small>${esc(f.composition)}</small></span><em>Details ›</em>`;
    $('#suit').checked = ui.suit;
    $('#undo').disabled = past.i < 1; $('#redo').disabled = past.i >= past.list.length - 1; cmp.disabled = past.i < 1;
    markList(); drawSummary(); syncStyle(); syncSaved();
  }
  function choose(code) {
    want = ui.suit ? { ...want, jacket: code, trousers: code } : { ...want, [ui.part]: code };
    apply(want);
  }
  sw.addEventListener('click', e => { const b = e.target.closest('.sw'); if (b) choose(b.dataset.code); });
  // start fetching the cloth while the finger is still on its way
  ['pointerover', 'pointerdown'].forEach(ev => sw.addEventListener(ev, e => { const b = e.target.closest('.sw'); if (b) getTile(b.dataset.code).catch(() => { }); }, { passive: true }));
  $('#pins').addEventListener('click', e => {
    const p = e.target.closest('[data-part]'), v = e.target.closest('[data-view]');
    if (p) { ui.part = p.dataset.part; show('fabric'); if (!isStacked()) sw.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' }); }
    else if (v) show(v.dataset.view);
  });
  $('#pfilters').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
    filter(d.kind === 'All' ? { kind: 'All', family: '', collection: '' } : d.kind ? { kind: ui.kind === d.kind ? 'All' : d.kind } : d.family ? { family: ui.family === d.family ? '' : d.family } : { collection: ui.collection === d.collection ? '' : d.collection });
  });
  sw.addEventListener('click', e => { if (e.target.id === 'clear-filters') { pq.value = ''; filter({ kind: 'All', family: '', collection: '', q: '' }); } });
  pq.addEventListener('input', () => filter({ q: pq.value }));
  // on a phone the keyboard takes half the screen: shrink the model while searching so results stay visible
  pq.addEventListener('focus', () => $('#builder').classList.add('searching'));
  pq.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== pq) $('#builder').classList.remove('searching'); }, 300));
  pq.addEventListener('keydown', e => { if (e.key === 'Enter') pq.blur(); });
  $('#suit').addEventListener('change', e => { ui.suit = e.target.checked; if (ui.suit) apply({ ...want, jacket: want[ui.part], trousers: want[ui.part] }); else syncUI(); });
  $('#swap').addEventListener('click', () => { ui.suit = false; apply({ ...want, jacket: want.trousers, trousers: want.jacket }); });
  $('#shuffle').addEventListener('click', () => {
    const pick = arr => arr[Math.floor(Math.random() * arr.length)];
    ui.suit = false;
    const j = pick(db.fabrics.filter(f => f.code !== want.jacket)) || db.fabrics[0], plains = db.fabrics.filter(f => isPlain(f) && f.code !== j.code);
    apply({ ...want, jacket: j.code, trousers: pick(plains.length ? plains : db.fabrics).code });
  });
  const isStacked = () => getComputedStyle($('#builder')).display === 'block';
  function show(v) {
    ui.view = v;
    $('#builder').dataset.view = v;
    $('#view-fabric').hidden = v !== 'fabric'; $('#view-style').hidden = v !== 'style';
    $('#tabs').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === v));
    if (v === 'style') openStyle();
    syncUI();
  }

  // a few cloths that are on screen are fetched ahead, so the first taps are instant; the rest load when wanted
  let ahead = 12, queue = [], busy = false, watcher = null;
  function watchList() {
    if (!window.IntersectionObserver || (navigator.connection && navigator.connection.saveData)) return;
    if (watcher) watcher.disconnect();
    if (ahead <= 0) return;
    queue = [];
    watcher = new IntersectionObserver(es => { es.forEach(e => { if (e.isIntersecting) queue.push(e.target.dataset.code); }); idle(fetchAhead); }, { rootMargin: '0px 0px 500px 0px' });
    sw.querySelectorAll('.sw').forEach(b => watcher.observe(b));
  }
  async function fetchAhead() {
    if (busy || !shown) return; busy = true;
    while (queue.length && ahead > 0) { ahead--; try { await getTile(queue.shift()); } catch { } await new Promise(idle); }
    busy = false; if (ahead <= 0 && watcher) watcher.disconnect();
  }

  // ---- style picker: small line drawings, colour dots for ties -------------------------------------------
  const jacketLines = (inner, y) => `<svg viewBox="0 0 72 78" aria-hidden="true"><path class="soft" d="M27 4 12 10C9 24 13 34 12 46c-1 9-2 17-2 25M45 4l15 6c3 14-1 24 0 36 1 9 2 17 2 25"/>${inner(y)}</svg>`;
  const lapels = {
    notch: y => `<path d="M27 4c-2 4-3 7-3 9l-6 6 7 3-4 4c3 ${(y - 26) * .4} 8 ${(y - 26) * .8} 15 ${y - 26}M45 4c2 4 3 7 3 9l6 6-7 3 4 4c-3 ${(y - 26) * .4}-8 ${(y - 26) * .8}-15 ${y - 26}M27 4l9 ${y - 4} 9-${y - 4}"/>`,
    peak: y => `<path d="M27 4c-2 4-3 7-3 9l-3 6-9-5 6 12c4 ${(y - 26) * .4} 11 ${(y - 26) * .8} 18 ${y - 26}M45 4c2 4 3 7 3 9l3 6 9-5-6 12c-4 ${(y - 26) * .4}-11 ${(y - 26) * .8}-18 ${y - 26}M27 4l9 ${y - 4} 9-${y - 4}"/>`,
    shawl: y => `<path d="M27 4C15 14 17 ${y - 14} 36 ${y}M45 4C57 14 55 ${y - 14} 36 ${y}M27 4l9 ${y - 4} 9-${y - 4}"/>`,
  };
  const front = y => `<path d="M36 ${y}c0 ${(71 - y) * .35} 0 ${(71 - y) * .6}-3 ${(71 - y) * .8}C31 70 27 71 10 71M36 ${y}c1 ${(71 - y) * .5} 2 ${(71 - y) * .7} 4 ${(71 - y) * .85}C42 71 46 71 62 71"/>`;
  function drawing(g, o) {
    const word = (o.id + ' ' + o.label).toLowerCase();
    if (/button/i.test(g.key)) {
      const n = +(word.match(/\d+/) || [0])[0];
      if (n >= 1 && n <= 4 && !/double|x/.test(word)) {
        const y = { 1: 47, 2: 42, 3: 35, 4: 31 }[n], gap = 8;
        return jacketLines(() => lapels.notch(y) + front(y) + Array.from({ length: n }, (_, i) => `<circle cx="41.5" cy="${y + 2.5 + i * gap}" r="2"/>`).join(''), y);
      }
    }
    if (/lapel/i.test(g.key)) { const k = Object.keys(lapels).find(k => word.includes(k)); if (k) return jacketLines(y => lapels[k](y) + front(y) + `<circle cx="41.5" cy="${y + 2.5}" r="2"/>`, 48); }
    return '';
  }
  function asDots(g) { return g.kind === 'overlay' && !/button/i.test(g.key); }
  let styleOpen = false;
  function openStyle() {
    if (styleOpen) return; styleOpen = true;
    $('#view-style').innerHTML = CHOICES.map(g => {
      const dots = asDots(g);
      return `<fieldset data-group="${esc(g.key)}"><legend>${esc(g.label)}</legend><div class="${dots ? 'dots' : 'tiles'}">` + g.options.map(o => {
        const art = dots ? `<i class="dye${o.src || o.colour || o.color ? '' : ' bare'}" style="background-color:${esc(o.colour || o.color || '')}"></i>` : drawing(g, o);
        return `<button class="opt" data-id="${esc(o.id)}">${art}<span>${esc(o.label)}</span></button>`;
      }).join('') + '</div></fieldset>';
    }).join('');
    // no colour given for a tie: take the average colour of its own picture
    CHOICES.filter(asDots).forEach(g => g.options.forEach(async o => {
      if (o.colour || o.color || !o.src) return;
      try {
        const d = pixelsOf(await getOverlay(o.src), 60, 90); let r = 0, gr = 0, b = 0, a = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 128) { r += d[i]; gr += d[i + 1]; b += d[i + 2]; a++; }
        if (a) $(`#view-style [data-group="${CSS.escape(g.key)}"] [data-id="${CSS.escape(o.id)}"] .dye`).style.backgroundColor = `rgb(${[r, gr, b].map(v => Math.round(v / a))})`;
      } catch { }
    }));
  }
  function syncStyle() {
    if (!CHOICES.length) return;
    $('#cur-style').textContent = styleWords(want).join(' · ');
    $('#view-style').querySelectorAll('[data-group]').forEach(s => s.querySelectorAll('.opt').forEach(b => b.setAttribute('aria-pressed', b.dataset.id === want.style[s.dataset.group])));
  }
  $('#view-style').addEventListener('click', e => {
    const b = e.target.closest('.opt'); if (!b) return;
    apply({ ...want, style: { ...want.style, [b.closest('[data-group]').dataset.group]: b.dataset.id } });
  });

  // ---- summary ----------------------------------------------------------------------------------------
  const patternOf = f => isPlain(f) ? 'Plain' : f.category + (f.pattern_repeat_cm ? ` · repeat about ${f.pattern_repeat_cm.map(v => +(+v).toFixed(1)).join(' × ')} cm` : '');
  function drawSummary() {
    $('#summary').innerHTML = '<h2>Your combination</h2>' + ['jacket', 'trousers'].map(p => {
      const f = byCode[want[p]];
      return `<article><img src="${esc(f.images.thumb)}" alt="" width="64" height="64"><div><span class="eyebrow">${p}</span><h3>${esc(f.name)}</h3><span class="code">${esc(f.code)}</span></div>
        <dl><dt>Composition</dt><dd>${esc(f.composition)}</dd><dt>Weave</dt><dd>${esc(f.weave)}</dd><dt>Pattern</dt><dd>${esc(patternOf(f))}</dd></dl>
        <a href="index.html#${esc(encodeURIComponent(f.code))}">Fabric details ›</a></article>`;
    }).join('') + (CHOICES.length ? `<article class="cut"><span class="eyebrow">Style</span><p>${esc(styleWords(want).join(' · '))}</p></article>` : '');
  }

  // ---- export: picture + specification strip ---------------------------------------------------------------
  async function exportCanvas(look) {
    paintFull(await gather(look));
    const fj = byCode[look.jacket], ft = byCode[look.trousers];
    if (document.fonts && document.fonts.load) { try { await Promise.all([document.fonts.load('600 30px Montserrat'), document.fonts.load('600 40px "Cormorant Garamond"')]); } catch { } }
    const thumbs = await Promise.all([fj, ft].map(f => loadImg(f.images.thumb).catch(() => null)));
    const k = W / 1200, extra = CHOICES.length ? 44 : 0, F = 250 + extra;      // the strip is designed for a 1200 px wide picture
    const c = makeCanvas(W, Math.round(H + F * k)), x = c.getContext('2d');
    x.drawImage(full, 0, 0);
    if (fullKey !== keyOf(look)) return exportCanvas(look);                    // another look was painted meanwhile
    x.translate(0, H); x.scale(k, k);
    x.fillStyle = '#fffdf9'; x.fillRect(0, 0, 1200, F + 2);
    x.textBaseline = 'alphabetic';
    const put = (str, X, Y, font, colour, max) => { x.font = font; x.fillStyle = colour; const w = x.measureText(str).width; if (max && w > max) { const m = font.match(/([\d.]+)px/); x.font = font.replace(m[0], (m[1] * max / w).toFixed(1) + 'px'); } x.fillText(str, X, Y); };
    const spaced = v => { if ('letterSpacing' in x) x.letterSpacing = v; };
    const sans = 'Montserrat, sans-serif', serif = '"Cormorant Garamond", Georgia, serif';
    spaced('11px'); put('MONTLINO', 48, 74, '600 34px ' + sans, '#1c1b19'); spaced('0px');
    put('Virtual suit builder', 48, 108, '500 19px ' + sans, '#6c675f');
    put(new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }), 48, 136, '500 19px ' + sans, '#6c675f');
    [[fj, 'JACKET'], [ft, 'TROUSERS']].forEach(([f, label], i) => {
      const y = 30 + i * 100, sx = 420, im = thumbs[i];
      if (im) { const s = Math.min(im.naturalWidth, im.naturalHeight); x.save(); x.beginPath(); x.roundRect ? x.roundRect(sx, y, 84, 84, 10) : x.rect(sx, y, 84, 84); x.clip(); x.imageSmoothingQuality = 'high'; x.drawImage(im, (im.naturalWidth - s) / 2, (im.naturalHeight - s) / 2, s, s, sx, y, 84, 84); x.restore(); }
      put(label + '  ·  ' + f.code, sx + 104, y + 24, '600 19px ' + sans, '#a5342e', 640);
      put(f.name, sx + 104, y + 56, '600 32px ' + serif, '#1c1b19', 640);
      put([f.composition, f.weave, f.width].filter(Boolean).join('  ·  '), sx + 104, y + 80, '500 17px ' + sans, '#6c675f', 640);
    });
    if (extra) { put('STYLE', 420, 248, '600 19px ' + sans, '#a5342e'); put(styleWords(look).join('  ·  '), 524, 248, '500 19px ' + sans, '#1c1b19', 640); }
    return c;
  }
  const picture = cache(2, async key => {                                        // the finished JPEG of a look, made once
    const look = past.list.find(l => keyOf(l) === key) || shown, c = await exportCanvas(look);
    return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('no picture')), 'image/jpeg', .92));
  });
  const fileName = l => ['MONTLINO', 'jacket-' + l.jacket, 'trousers-' + l.trousers, ...CHOICES.filter(g => l.style[g.key] !== g.def).map(g => g.key + '-' + l.style[g.key])].join('_').replace(/[^\w.-]+/g, '-') + '.jpg';
  const linkOf = l => siteUrl('builder.html?' + lookQuery(l));
  const shareText = l => `MONTLINO suit combination\nJacket: ${l.jacket} – ${byCode[l.jacket].name}\nTrousers: ${l.trousers} – ${byCode[l.trousers].name}\n${CHOICES.length ? 'Style: ' + styleWords(l).join(', ') + '\n' : ''}${linkOf(l)}`;
  const prepare = () => { if (shown) picture(keyOf(shown)).catch(() => { }); };      // begin on touch, so the click has the picture at hand
  $('#download').addEventListener('pointerdown', prepare);
  $('#share').addEventListener('pointerdown', prepare);
  $('#download').addEventListener('click', async () => {
    if (!shown) return;
    const look = shown;
    try {
      const a = document.createElement('a'); a.href = URL.createObjectURL(await picture(keyOf(look))); a.download = fileName(look);
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 20000);
      toast('Picture downloaded');
    } catch { toast('The picture could not be made – please try again'); }
  });
  $('#share').addEventListener('click', async () => {
    if (!shown) return;
    const look = shown; closeBoxes();
    try {
      const file = new File([await picture(keyOf(look))], fileName(look), { type: 'image/jpeg' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], text: shareText(look), title: 'MONTLINO suit combination' }); return; }
    } catch (e) { if (e.name === 'AbortError') return; }
    $('#share-wa').href = whatsappLink(db, shareText(look));                    // desktop and older phones: WhatsApp with the look as a link
    openBox($('#sharebox'));
  });
  $('#share-wa').addEventListener('click', () => closeBoxes());
  $('#share-copy').addEventListener('click', async () => {
    const link = linkOf(shown);
    try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { window.prompt('Copy this link', link); }
    closeBoxes();
  });
  let opener = null;
  function openBox(box) { opener = document.activeElement; $('#toast').classList.remove('on'); box.hidden = false; box.classList.add('open'); if (matchMedia('(min-width:1180px)').matches) box.scrollIntoView({ block: 'nearest' }); if (box.id === 'saved-wrap') $('#open-saved').setAttribute('aria-expanded', 'true'); box.querySelector('a,button.pick,button')?.focus({ preventScroll: true }); }
  function closeBoxes() {
    $('#sharebox').hidden = true; $('#saved-wrap').classList.remove('open'); $('#open-saved').setAttribute('aria-expanded', 'false');
    if (opener) { opener.focus({ preventScroll: true }); opener = null; }
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeBoxes(); });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.sharebox,.saved,.cta')) { opener = null; closeBoxes(); } });
  $('#side').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeBoxes(); });

  // ---- saved looks (kept on this device) -----------------------------------------------------------------
  const KEY = 'montlino.looks.v1';
  const getLooks = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
  const asLook = l => ({ jacket: l.j, trousers: l.t, style: cleanStyle(l.s) });
  const usable = l => byCode[l.j] && byCode[l.t];                                // a fabric may have left the library since
  const sameLook = (l, key) => usable(l) && keyOf(asLook(l)) === key;
  function putLooks(looks) { try { localStorage.setItem(KEY, JSON.stringify(looks)); } catch { return false; } finally { syncSaved(true); } return true; }
  let savedKey = null;
  function syncSaved(force) {
    const looks = getLooks().filter(usable), sig = looks.map(l => l.ts).join();
    const on = !!shown && looks.some(l => sameLook(l, keyOf(want)));
    $('#save').setAttribute('aria-pressed', on); $('#save-label').textContent = on ? 'Saved' : 'Save';
    if (!force && sig === savedKey) return; savedKey = sig;
    $('#saved-wrap').hidden = $('#open-saved').hidden = !looks.length; $('#saved-n').textContent = looks.length;
    if (!looks.length) closeBoxes();
    $('#saved').innerHTML = looks.map(l => `<div class="saved-item"><button class="pick" data-ts="${+l.ts}" aria-label="Open saved look: ${esc(describe(asLook(l)))}"><img src="${esc(l.img)}" alt=""></button>
      <button class="del" data-del="${+l.ts}" aria-label="Remove saved look ${esc(l.j)} with ${esc(l.t)}">×</button><small><span>${esc(l.j)}</span><span>${esc(l.t)}</span></small></div>`).join('');
  }
  $('#open-saved').addEventListener('click', () => { const w = $('#saved-wrap'), was = w.classList.contains('open'); closeBoxes(); if (!was) openBox(w); });
  $('#save').addEventListener('click', async () => {
    if (!shown) return;
    const look = shown, key = keyOf(look), looks = getLooks();
    if (looks.some(l => sameLook(l, key))) { putLooks(looks.filter(l => !sameLook(l, key))); toast('Removed from saved looks'); return; }
    paintFull(await gather(look));
    const t = makeCanvas(168, Math.round(168 * H / W)), x = t.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(full, 0, 0, t.width, t.height);
    const item = { j: look.jacket, t: look.trousers, img: t.toDataURL('image/jpeg', .82), ts: Date.now() }; if (STYLE.length) item.s = look.style;
    toast(putLooks([item, ...looks].slice(0, 12)) ? 'Look saved on this device' : 'Could not save on this device');
  });
  $('#saved').addEventListener('click', e => {
    const d = e.target.closest('[data-del]'), p = e.target.closest('[data-ts]'), looks = getLooks();
    if (d) putLooks(looks.filter(l => l.ts !== +d.dataset.del));
    else if (p) { const l = looks.find(l => l.ts === +p.dataset.ts); if (l) { ui.suit = false; closeBoxes(); apply(asLook(l)); } }
  });
  window.addEventListener('storage', e => { if (e.key === KEY) syncSaved(true); });

  // ---- start --------------------------------------------------------------------------------------------
  const header = $('.site-header'), measure = () => document.documentElement.style.setProperty('--hdr', header.offsetHeight + 'px');
  measure();
  if (window.ResizeObserver) { new ResizeObserver(measure).observe(header); new ResizeObserver(resize).observe(stage); } else window.addEventListener('resize', () => { measure(); resize(); });
  $('#tabs').hidden = !CHOICES.length; $('#builder').classList.toggle('has-style', !!CHOICES.length);
  resize(); drawFilters(); show('fabric'); drawList();
  const cut0 = STYLE.find(g => g.kind === 'variant');                       // first paint: the neutral suit, while the cloth is on its way
  loadImg((cut0 && optOf(cut0, want).dir || 'model').replace(/\/$/, '') + '/base.jpg').then(img => {
    if (shown || !view.w) return;
    const s = fitScale() * view.dpr; ctx.drawImage(img, (canvas.width - W * s) / 2, (canvas.height - H * s) / 2, W * s, H * s);
  }, () => { });
  const ok = await apply(want);
  if (unknown.length) toast(`${unknown.join(' and ')} is not in the library`);
  if (ok) { idle(fetchAhead); idle(() => listsOf(kitNow.pack)); }                  // … and the first zoom gesture finds its lists ready
})();
