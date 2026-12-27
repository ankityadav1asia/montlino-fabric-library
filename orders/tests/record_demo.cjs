#!/usr/bin/env node
/* Records the order desk video (site/orders/demo.mp4):   node orders/tests/record_demo.cjs
 * The real screen is used with real clicks; only the camera, the pointer and the captions are drawn on top.
 * Frames are taken one by one, so the video is smooth on any computer. Needs ffmpeg and pdftoppm. No sound. */
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const SITE = path.resolve(__dirname, '../../site'), TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orders-demo-'));
const W = 1280, H = 720, BAND = 92, VH = H - BAND, SCALE = 1.5, FPS = 30;          // 1920 x 1080
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const sleep = ms => new Promise(r => setTimeout(r, ms)), ease = t => t < .5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
const START = Date.parse(new Date().toISOString().slice(0, 10) + 'T04:32:00Z');       // 10:02 in India

/* drawn on top of the page */
function overlay([W, VH, BAND]) {
  const css = document.createElement('style');
  css.textContent = `*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent}
    html,body{overflow:hidden!important;height:100%}
    #v-view{position:fixed;left:0;top:0;width:${W}px;height:${VH}px;overflow:hidden;background:var(--paper)}
    #v-cam{width:${W}px;height:${VH}px;transform-origin:0 0}
    #v-cam .od{height:${VH - 61}px;min-height:0;padding-block:14px}#v-cam #bar,#v-cam .wa-ideas{display:none!important}
    #v-band{position:fixed;left:0;bottom:0;width:100%;height:${BAND}px;background:#1c1b19;color:#f8f5ee;display:flex;align-items:center;gap:32px;padding:0 34px;box-sizing:border-box;font-family:Montserrat,sans-serif}
    #v-cap{flex:1;font-size:25px;line-height:1.28;font-weight:600;text-wrap:balance}
    #v-tag{font-size:14px;line-height:1.35;color:#c9c2b4;text-align:right;white-space:pre}
    #v-cur{position:fixed;left:0;top:0;width:30px;height:34px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}
    #v-tap{position:fixed;width:60px;height:60px;margin:-30px;border-radius:50%;border:3px solid #a5342e;opacity:0}
    #v-ring{position:fixed;border:3px solid #a5342e;border-radius:10px;opacity:0;box-shadow:0 0 0 4px rgba(165,52,46,.16)}
    #v-pdf{position:fixed;left:0;top:0;width:${W}px;height:${VH}px;background:rgba(28,27,25,.62);opacity:0;overflow:hidden}
    #v-pdf img{position:absolute;left:${(W - 780) / 2}px;top:0;width:780px;box-shadow:0 12px 50px rgba(0,0,0,.4)}
    #v-card{position:fixed;inset:0;background:var(--paper);opacity:0;display:grid;place-content:center;justify-items:start;padding:0 150px;color:var(--ink);font-family:Montserrat,sans-serif}
    #v-card h1{font:500 76px/1.06 "Cormorant Garamond",serif;margin:0 0 20px;max-width:15ch}#v-card p{font-size:25px;line-height:1.5;margin:0;max-width:44ch;color:#3a3732}
    #v-card table{border-collapse:collapse;font-size:24px;line-height:1.4}#v-card td{padding:14px 44px 14px 0;border-top:1px solid var(--line-strong);vertical-align:top}#v-card tr:first-child td{border:0}#v-card td:first-child{font-weight:600;white-space:nowrap}
    #v-card small{font-size:18px;color:#5d584f;margin-top:26px}`;
  document.head.append(css);
  const el = (id, html = '') => { const e = document.createElement('div'); e.id = id; e.style.pointerEvents = 'none'; e.innerHTML = html; document.body.append(e); return e; };
  const view = el('v-view'), cam = document.createElement('div'); view.style.pointerEvents = 'auto'; cam.id = 'v-cam'; view.append(cam); cam.append(document.querySelector('header'), document.querySelector('main'));
  const ring = el('v-ring'), pdf = el('v-pdf', '<img alt="">'), tap = el('v-tap'), cur = el('v-cur', '<svg viewBox="0 0 30 34" width="30" height="34"><path d="M3 2v25l6.6-6 4.2 10 4.8-2-4.2-9.8h9z" fill="#1c1b19" stroke="#fff" stroke-width="2.2" stroke-linejoin="round"/></svg>'), card = el('v-card');
  const band = el('v-band', '<div id="v-cap"></div><div id="v-tag">Test data\nWhatsApp and Google Sheet simulated</div>');
  band.style.zIndex = 5; pdf.style.zIndex = 4; card.style.zIndex = 6; cur.style.zIndex = 7; tap.style.zIndex = 7; ring.style.zIndex = 3;
  window.__set = s => {
    if (s.cam) cam.style.transform = `translate(${s.cam[0]}px,${s.cam[1]}px) scale(${s.cam[2]})`;
    if (s.cur) cur.style.transform = `translate(${s.cur[0] - 3}px,${s.cur[1] - 2}px)`;
    if (s.curOn !== undefined) cur.style.opacity = s.curOn;
    if (s.tap) { tap.style.left = s.tap[0] + 'px'; tap.style.top = s.tap[1] + 'px'; tap.style.opacity = s.tap[2]; tap.style.transform = `scale(${s.tap[3]})`; }
    if (s.cap !== undefined) document.querySelector('#v-cap').textContent = s.cap; if (s.capOn !== undefined) document.querySelector('#v-cap').style.opacity = s.capOn;
    if (s.pdf !== undefined) pdf.style.opacity = s.pdf; if (s.pdfY !== undefined) pdf.firstChild.style.transform = `translateY(${s.pdfY}px)`;
    if (s.card !== undefined) card.style.opacity = s.card; if (s.html !== undefined) card.innerHTML = s.html;
    if (s.ring) Object.assign(ring.style, { left: s.ring[0] + 'px', top: s.ring[1] + 'px', width: s.ring[2] + 'px', height: s.ring[3] + 'px' }); if (s.ringOn !== undefined) ring.style.opacity = s.ringOn;
    if (s.scroll) document.querySelector(s.scroll[0]).scrollTop = s.scroll[1];
  };
}

class Film {
  constructor(page, name) { this.p = page; this.name = name; this.list = []; this.n = 0; this.t = 0; this.cam = [0, 0, 1]; this.cur = [W * .6, VH * .7]; this.cap = ''; fs.mkdirSync(path.join(TMP, name)); }
  set(s) { return this.p.evaluate(s => window.__set(s), s); }
  async shot(frames) {
    const f = path.join(TMP, this.name, String(this.n++).padStart(5, '0') + '.jpg');
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 94, optimizeForSpeed: true, clip: { x: 0, y: 0, width: W, height: H, scale: SCALE } });
    fs.writeFileSync(f, Buffer.from(data, 'base64')); this.list.push(`file '${f}'\nduration ${(frames / FPS).toFixed(5)}`); this.last = f; this.t += frames / FPS;
  }
  async hold(sec) { await this.p.clock.setFixedTime(START + (this.t + sec) * 1000); await this.shot(Math.max(1, Math.round(sec * FPS))); }
  async tween(sec, fn) { const n = Math.max(1, Math.round(sec * FPS)); for (let i = 1; i <= n; i++) { await this.set(fn(ease(i / n), i / n)); await this.shot(1); } }
  /* camera: [panel, size, top 0 … bottom 1]; never past the edge of the page */
  async aim(at) {
    if (!at) return [0, 0, 1];
    const [sel, s, v] = at, [x, y, z] = this.cam, r = await this.p.$eval(sel, (e, v) => { const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height * v]; }, v), cx = (r[0] - x) / z, cy = (r[1] - y) / z;
    return [Math.min(0, Math.max(W - W * s, W / 2 - cx * s)), Math.min(0, Math.max(VH - VH * s, VH * v + 14 * (1 - 2 * v) - cy * s)), s];
  }
  async go({ cap, at, sec = .8, scroll }) {                              // caption and camera change together
    const a = this.cam, b = at === undefined ? a : await this.aim(at), old = this.cap, from = scroll ? await this.p.$eval(scroll[0], e => e.scrollTop) : 0; let swapped = cap === undefined;
    await this.tween(sec, (e, l) => {
      const o = { cam: a.map((v, i) => v + (b[i] - v) * e) };
      if (cap !== undefined) { if (l < .4) Object.assign(o, { cap: old, capOn: 1 - l / .4 }); else Object.assign(o, { cap, capOn: Math.min(1, (l - .4) / .4) }); }
      if (scroll) o.scroll = [scroll[0], from + (scroll[1] - from) * e];
      return o;
    });
    this.cam = b; if (cap !== undefined) this.cap = cap; await this.p.$eval('#v-cap', e => { e.style.opacity = 1; });
  }
  async point(sel, sec = .55) {
    const r = await this.p.$eval(sel, e => { const b = e.getBoundingClientRect(); return [b.x + Math.min(b.width * .6, b.width - 14), b.y + b.height * .55]; }), a = this.cur;
    if (r[1] > VH || r[1] < 0 || r[0] < 0 || r[0] > W) throw new Error(`${sel} is outside the picture (${r.map(Math.round)}).`);
    await this.p.mouse.move(...r); await this.tween(sec, e => ({ cur: [a[0] + (r[0] - a[0]) * e, a[1] + (r[1] - a[1]) * e] })); this.cur = r;
  }
  async click(sel, after = .25) {
    await this.point(sel); await this.hold(.12); await this.p.mouse.click(...this.cur); await sleep(140);
    await this.tween(.26, (e, l) => ({ tap: [...this.cur, 1 - l, .35 + .65 * l] })); if (after) await this.hold(after);
  }
  async type(text) { await this.click('#msg', .1); for (const ch of text) { await this.p.keyboard.type(ch); await this.shot(ch === ' ' ? 2 : 1); } await this.hold(.35); }
  async ring(sel, sec, last = sel) {
    const r = await this.p.evaluate(([a, b]) => { const p = document.querySelector(a).getBoundingClientRect(), q = document.querySelector(b).getBoundingClientRect(); return [p.x - 5, p.y - 3, q.right - p.x + 4, q.bottom - p.y]; }, [sel, last]);
    await this.tween(.25, e => ({ ring: r, ringOn: e })); await this.hold(sec); await this.tween(.2, e => ({ ringOn: 1 - e }));
  }
  async pdf(sel, sec) {                                                          // the very file the page made
    await this.click(sel, 0); await this.p.waitForFunction(() => window.__blob); await sleep(100);
    const b = await this.p.evaluate(async () => { const a = new Uint8Array(await window.__blob.arrayBuffer()); window.__blob = null; let s = ''; for (const x of a) s += String.fromCharCode(x); return btoa(s); });
    const f = path.join(TMP, `${this.name}-${this.n}`); fs.writeFileSync(f + '.pdf', Buffer.from(b, 'base64')); execFileSync('pdftoppm', ['-r', '150', '-png', '-singlefile', f + '.pdf', f]);
    await this.p.$eval('#v-pdf img', async (i, u) => { i.src = u; await i.decode(); }, 'data:image/png;base64,' + fs.readFileSync(f + '.png', 'base64'));
    await this.tween(.45, e => ({ pdf: e, pdfY: 22 + 120 * (1 - e), curOn: 1 - e })); await this.hold(sec);
    await this.tween(.8, e => ({ pdfY: 22 - 70 * e })); await this.hold(1); await this.tween(.35, e => ({ pdf: 1 - e, curOn: e }));
  }
  async card(html, sec, first) { await this.set({ html, card: first ? 1 : 0, curOn: 0 }); if (!first) await this.tween(.5, e => ({ card: e })); await this.hold(sec); }
  async uncard() { await this.tween(.6, e => ({ card: 1 - e, curOn: e })); }
  /* a prepared situation from the page's own list; its text bar is hidden in the video */
  async situation(id) { await this.p.evaluate(id => { const s = document.querySelector('#situation'); s.value = id; s.dispatchEvent(new Event('change', { bubbles: true })); }, id); await sleep(200); }
  async step() { await this.p.evaluate(() => document.querySelector('[data-do=play-next]').click()); await sleep(200); }
  async stop() { await this.p.evaluate(() => document.querySelector('[data-do=play-stop]')?.click()); await sleep(50); }
  file() { const f = path.join(TMP, this.name + '.txt'); fs.writeFileSync(f, this.list.join('\n') + `\nfile '${this.last}'\n`); return f; }
}

/* ---------- part 1: one order from start to finish ---------- */
async function order(f) {
  const top = ['.wa', 1.4, 0], end = ['.wa', 1.4, 1], desk = ['.desk', 1.3, 0];
  await f.card('<h1>WhatsApp order to final invoice</h1><p>The MONTLINO order desk, from the customer’s message to the invoice.</p><small>Working prototype. Test data; WhatsApp and the Google Sheet are simulated.</small>', 3.4, true);
  f.cap = 'WhatsApp groups on the left, the order desk for staff on the right.'; await f.set({ cap: f.cap }); await f.uncard(); await f.hold(2.4);
  await f.go({ cap: 'A customer orders on WhatsApp, in their own words.', at: end }); await f.type('Namaste ji, WLS-12 5 mtr, WLS-03 3.5m bhej do'); await f.click('#box button', 0); await f.go({ at: top, sec: .5 }); await f.hold(.7);
  await f.go({ cap: 'Codes and metres are read, and stock is checked. A draft PI is ready.', at: desk }); await f.hold(3.4);
  await f.click('[data-tab=sheet]', .2); await f.go({ cap: 'The metres are reserved in the stock sheet, so nobody else can buy them.' }); await f.ring('.g tbody tr:nth-child(3) td', 3, '.g tbody tr:nth-child(3) td:last-child');
  await f.click('[data-tab=orders]', .1); await f.go({ cap: 'Staff approve the PI. This step needs a person.' }); await f.hold(.9); await f.click('[data-act=approvePI]', .5);
  await f.go({ cap: 'The customer gets the PI as a PDF, with the bank details.', at: end }); await f.hold(1.4); await f.pdf('#log .m:last-child .file', 2.6);
  await f.go({ cap: 'The customer pays and sends the reference number.', sec: .5 }); await f.type('Payment done. UTR 426712345678'); await f.click('#box button', 1.4);
  await f.go({ cap: 'Accounts are told at once: reference, customer name and PI.', at: top }); await f.click('[data-chat=accounts]', 0); await f.ring('#log .m:last-child .b', 3);
  await f.go({ cap: 'The Cutting group gets the PI at the same moment.' }); await f.click('[data-chat=cutting]', 0); await f.hold(3);
  await f.go({ cap: 'Accounts check the bank and confirm. This always stays with a person.' }); await f.click('[data-chat=accounts]', .5); await f.click('[data-cmd^=OK]', .3); await f.go({ at: end, sec: .5 }); await f.hold(1.2);
  await f.go({ cap: 'Cutting report that the fabric is cut.', at: top }); await f.click('[data-chat=cutting]', .4); await f.go({ at: end, sec: .4 }); await f.click('[data-cmd^=CUT]', .8);
  await f.go({ cap: 'Paid, cut, and stock updated: the final invoice can be made.', at: desk }); await f.ring('.checks', 2.2); await f.click('[data-act=invoice]', .8);
  await f.go({ cap: 'The invoice goes to the customer.', at: top }); await f.click('[data-chat=c1]', .3); await f.go({ at: end, sec: .4 }); await f.hold(.4); await f.pdf('#log .m:last-child .file', 2.2);
  await f.go({ cap: 'The order status is kept up to date in the sheet.', at: desk }); await f.click('[data-tab=sheet]', 0); await f.go({ at: ['.desk', 1.3, 1], scroll: ['#body', 5000], sec: 1 }); await f.ring('.g.wide tbody td', 2.8, '.g.wide tbody td:nth-child(6)');
}

/* ---------- part 2: when something goes wrong ---------- */
async function trouble(f) {
  const end = ['.wa', 1.4, 1];
  await f.card('<h1>When something goes wrong</h1><p>Four situations the order desk handles.</p>', 2.2, true);
  await f.situation('short'); f.cam = await f.aim(end); f.cap = 'Not enough stock: the customer hears what is available and chooses.'; await f.set({ cam: f.cam, cap: f.cap }); await f.uncard(); await f.hold(4.2); await f.stop();
  await f.situation('duplicate'); await f.step(); await f.go({ cap: 'Same order twice: the customer is asked first. Nothing more is reserved.' }); await f.hold(4.4); await f.stop();
  await f.situation('wrongref'); for (let i = 0; i < 3; i++) await f.step(); await f.go({ cap: 'Payment not found: Cutting is told to stop at once.' }); await f.hold(4); await f.stop();
  await f.situation('fail'); await f.step(); await f.go({ cap: 'A message fails: it is tried four times, then staff see a red notice.', at: ['.desk', 1.3, 0] }); await f.hold(3.4);
  await f.p.evaluate(() => { document.querySelector('[data-tab=settings]').click(); const s = document.querySelector('[data-lab=fail]'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); }); await sleep(120); await f.p.evaluate(() => document.querySelector('[data-tab=orders]').click());
  await f.go({ cap: 'WhatsApp works again. One click sends it to Accounts.' }); await f.click('[data-resend]', .3); await f.go({ at: ['.wa', 1.4, 0] }); await f.hold(2.6);
  await f.card(`<table><tr><td>By itself</td><td>Reading orders, stock check, draft PI, messages to Accounts and Cutting, stock and status updates</td></tr>
    <tr><td>By a person</td><td>Approving the PI, confirming the payment, cutting, making the final invoice</td></tr><tr><td>Still to do</td><td>Connecting a real WhatsApp number and Google Sheet</td></tr></table>`, 6.5);
}

(async () => {
  const site = http.createServer((q, r) => {
    const f = path.join(SITE, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
    if (!f.startsWith(SITE) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  }).listen(0);
  const browser = await chromium.launch();
  const part = async (name, play) => {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: SCALE, timezoneId: 'Asia/Kolkata' }), p = await ctx.newPage(), f = new Film(p, name);
    p.on('dialog', d => d.accept()); p.on('pageerror', e => { throw e; });
    await p.clock.setFixedTime(START);
    await p.addInitScript(() => { const make = URL.createObjectURL; URL.createObjectURL = b => { window.__blob = b; return make.call(URL, b); }; window.open = () => ({}); });
    await p.goto(`http://localhost:${site.address().port}/orders/`); await p.waitForSelector('#chats button'); await p.evaluate(overlay, [W, VH, BAND]); await p.evaluate(() => document.fonts.ready); await sleep(300);
    f.cdp = await ctx.newCDPSession(p); await f.set({ cam: f.cam, cur: f.cur }); await play(f); await ctx.close(); console.log(name, f.t.toFixed(1) + ' s,', f.n, 'pictures'); return f.file();
  };
  const lists = await Promise.all([part('1-order', order), part('2-trouble', trouble)]); await browser.close(); site.close();
  const out = path.join(SITE, 'orders/demo.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...lists.flatMap(l => ['-f', 'concat', '-safe', '0', '-i', l]), '-filter_complex', `[0:v]fps=${FPS},format=yuv420p,setsar=1[a];[1:v]fps=${FPS},format=yuv420p,setsar=1[b];[a][b]concat=n=2:v=1[v]`, '-map', '[v]', '-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-movflags', '+faststart', out]);
  console.log('site/orders/demo.mp4', execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size', '-of', 'csv=p=0', out]).toString().trim());
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '44', '-i', out, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '4', out.replace('demo.mp4', 'demo-poster.jpg')]);
  if (process.env.KEEP) console.log(TMP); else fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
