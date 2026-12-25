#!/usr/bin/env node
/* Records the demo video (site/demo.mp4):   node tests/record_demo.cjs
 * Everything shown is live: the pipeline really runs, on a swatch photo, in a temporary copy of the
 * project from which that fabric has been removed, so the library itself is not touched. */
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
const ROOT = path.resolve(__dirname, '..'), SITE = path.join(ROOT, 'site');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'montlino-demo-')), FR = path.join(TMP, 'frames'); fs.mkdirSync(FR);
const W = 1440, H = 810, sleep = ms => new Promise(r => setTimeout(r, ms));
const db = JSON.parse(fs.readFileSync(path.join(SITE, 'data/fabrics.json')));
const NEW = db.fabrics.find(f => f.code === 'WLS-15') || db.fabrics.find(f => f.category !== 'Solid');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.woff2': 'font/woff2' };

function sandbox() {
  const d = path.join(TMP, 'sandbox');
  for (const p of ['pipeline', 'catalog']) fs.cpSync(path.join(ROOT, p), path.join(d, p), { recursive: true, filter: s => !s.includes('__pycache__') });
  fs.mkdirSync(path.join(d, 'inbox'), { recursive: true }); fs.mkdirSync(path.join(d, 'site/data'), { recursive: true });
  fs.writeFileSync(path.join(d, 'site/data/fabrics.json'), JSON.stringify({ ...db, fabrics: db.fabrics.filter(f => f.code !== NEW.code) }));
  const csv = path.join(d, 'catalog/labels.csv');
  fs.writeFileSync(csv, fs.readFileSync(csv, 'utf8').split('\n').filter(l => !l.includes(`,${NEW.code},`)).join('\n'));
  fs.copyFileSync(path.join(ROOT, 'source', NEW.collection, NEW.source_photo), path.join(d, 'inbox', 'IMG_2041.jpg'));
  return d;
}

(async () => {
  const roots = { '/': SITE, '/_tmp/': TMP };
  const server = http.createServer((q, r) => {
    const u = decodeURIComponent(q.url.split('?')[0]), pre = u.startsWith('/_tmp/') ? '/_tmp/' : '/';
    const f = path.join(roots[pre], u.slice(pre.length).replace(/^$|\/$/, m => m + 'index.html'));
    if (!fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  }).listen(0);
  const U = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch();
  const segments = [];
  async function segment(name, opts, fn) {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, ...opts });
    const p = await ctx.newPage(), dir = path.join(FR, name); fs.mkdirSync(dir);
    await p.addInitScript(() => addEventListener('DOMContentLoaded', () => {
      const s = document.createElement('style');
      s.textContent = `#cap{position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#1c1b19;color:#f5f2ec;font:600 17px/1.35 Montserrat,sans-serif;padding:13px 26px;opacity:0;transition:opacity .25s;pointer-events:none}#cap.on{opacity:.96}
        #cur{position:fixed;z-index:99998;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgba(165,52,46,.35);border:2px solid #a5342e;pointer-events:none;left:-50px;transition:left .35s,top .35s}`;
      document.head.append(s);
      for (const id of ['cap', 'cur']) { const e = document.createElement('div'); e.id = id; document.body.append(e); }
      const t = sessionStorage.cap; if (t) { cap.textContent = t; cap.className = 'on'; }
      addEventListener('mousemove', e => { cur.style.left = e.clientX + 'px'; cur.style.top = e.clientY + 'px'; }, true);
    }));
    const cdp = await ctx.newCDPSession(p), frames = [];
    cdp.on('Page.screencastFrame', async f => {
      const n = path.join(dir, String(frames.length).padStart(5, '0') + '.jpg'); fs.writeFileSync(n, Buffer.from(f.data, 'base64'));
      frames.push([f.metadata.timestamp, n]); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => { });
    });
    const cap = async (t, ms = 0) => {
      await p.evaluate(t => { sessionStorage.cap = t; const c = document.querySelector('#cap'), d = document.querySelector('dialog[open]'); if (d) d.append(c); else document.body.append(c); c.textContent = t; c.className = 'on'; }, t); await sleep(ms);
    };
    const click = async (sel, ms = 900) => { const e = p.locator(sel).first(); await e.scrollIntoViewIfNeeded(); await e.hover(); await sleep(420); await e.click(); await sleep(ms); };
    await fn({ p, cap, click, start: () => cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 }) });
    const end = Date.now() / 1000; await cdp.send('Page.stopScreencast'); await sleep(150);
    const list = frames.map(([t, n], i) => `file '${n}'\nduration ${Math.max(0.01, (i + 1 < frames.length ? frames[i + 1][0] : end) - t).toFixed(3)}`).join('\n') + `\nfile '${frames.at(-1)[1]}'\n`;
    fs.writeFileSync(path.join(TMP, name + '.txt'), list); segments.push(name); await ctx.close();
  }

  // 1 ── the pipeline, live
  await segment('1-pipeline', {}, async ({ p, cap, start }) => {
    const dir = sandbox();
    await p.goto(U + 'index.html');
    await p.evaluate(() => { document.body.innerHTML = `<style>body{background:#f5f2ec}.g{display:grid;grid-template-columns:340px 1fr;gap:28px;padding:28px 34px}.g h3{font:600 13px Montserrat;letter-spacing:.12em;text-transform:uppercase;color:#6c675f;margin:0 0 10px}.g img{width:100%;border-radius:10px;display:block}pre{background:#1c1b19;color:#e9e4d8;border-radius:10px;padding:18px;font:14px/1.55 ui-monospace,Menlo,monospace;height:236px;margin:0;white-space:pre-wrap;overflow:hidden}.o{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:18px;opacity:0;transition:opacity .5s}.o.on{opacity:1}.o div>div,.o img{height:250px;border-radius:10px;object-fit:cover}</style><div class="g"><section><h3>New photo in inbox/</h3><img id="ph"></section><section><h3>Pipeline</h3><pre id="t"></pre><div class="o" id="o"><div><h3>Digital fabric</h3><img id="sw"></div><div><h3>Seamless repeat</h3><div id="ti"></div></div></div></section></div>`; });
    await p.evaluate(u => { document.querySelector('#ph').src = u; }, U + '_tmp/sandbox/inbox/IMG_2041.jpg'); await sleep(500);
    await p.evaluate(() => { const c = document.createElement('div'); c.id = 'cap'; document.body.append(c); });
    await start(); await cap('1 · A new swatch photo is dropped into the inbox. Nothing is edited by hand.', 2600);
    const out = t => p.evaluate(t => { document.querySelector('#t').textContent += t; }, t);
    await out('$ python3 pipeline/process_swatches.py\n'); await cap('The pipeline reads the label, straightens the cloth, evens the light, removes the label and measures the check.');
    await new Promise((res, rej) => { const c = spawn('python3', ['pipeline/process_swatches.py', '--jobs', '1'], { cwd: dir }); c.stdout.on('data', d => out(String(d).replace(/^ {6,}/gm, '  '))); c.on('close', k => k ? rej(new Error('pipeline failed')) : res()); });
    const e = JSON.parse(fs.readFileSync(path.join(dir, 'site/data/fabrics.json'))).fabrics.find(f => f.source_photo === 'IMG_2041.jpg');
    await p.evaluate(([b, e]) => { document.querySelector('#sw').src = b + e.images.swatch; const t = document.querySelector('#ti'); t.style.background = `url(${b + e.images.tile}) 0 0/${e.tile.w_cm * 13}px ${e.tile.h_cm * 13}px`; document.querySelector('#o').classList.add('on'); }, [U + '_tmp/sandbox/site/', e]);
    await cap(`Read automatically: ${e.code} ${e.name}, ${e.composition}. It waits for a person to confirm the label.`, 5200);
  });
  // 2 ── library + PDF
  await segment('2-library', {}, async ({ p, cap, click, start }) => {
    await p.goto(U + 'index.html'); await p.waitForSelector('.card'); await sleep(700); await start();
    await cap(`2 · The digital library: ${db.fabrics.length} fabrics, organised by collection.`, 2400);
    await p.locator('#q').hover(); await p.locator('#q').click(); await cap('Search by fabric code, name, collection, colour or composition.', 500);
    await p.keyboard.type('windowpane', { delay: 90 }); await sleep(1500); await p.fill('#q', ''); await p.keyboard.type(NEW.code.toLowerCase(), { delay: 130 }); await sleep(1300);
    await click('.card', 1100); await cap('Each fabric: code, composition, category, repeat – and the original photo to compare.', 2600);
    await click('dialog[open] [data-view="repeat"]', 1500); await click('dialog[open] [data-view="source"]', 1900);
  });
  const pages = path.join(TMP, 'pdf'); execFileSync('pdftoppm', ['-r', '70', '-png', path.join(SITE, db.collections[0].pdf), pages]);
  await segment('3-pdf', {}, async ({ p, cap, start }) => {
    await p.goto(U + 'index.html');
    await p.evaluate(s => { document.body.innerHTML = `<div style="display:flex;gap:18px;padding:26px 34px 90px;overflow:hidden" id="r">${s.map(x => `<img src="${x}" style="height:600px;box-shadow:0 6px 24px rgba(0,0,0,.18)">`).join('')}</div><div id="cap"></div>`; }, fs.readdirSync(TMP).filter(f => /^pdf-\d+\.png$/.test(f)).sort().map(f => U + '_tmp/' + f));
    await sleep(700); await start(); await cap('3 · The collection PDF is generated from the same data.', 1500);
    await p.evaluate(() => { const r = document.querySelector('#r'), w = r.scrollWidth - innerWidth; r.style.width = 'max-content'; document.body.style.overflow = 'hidden'; r.style.willChange = 'transform'; r.style.transition = 'transform 5.5s ease-in-out'; r.style.transform = `translateX(${-w}px)`; }); await sleep(5700); await sleep(900);
  });
  // 4 ── suit builder
  const plain = db.fabrics.filter(f => f.category === 'Solid'), grey = plain.find(f => f.colour_family === 'Grey'), checks = db.fabrics.filter(f => f.category !== 'Solid');
  await segment('4-builder', { acceptDownloads: true }, async ({ p, cap, click, start }) => {
    await p.goto(U + 'builder.html'); await p.waitForFunction(() => document.querySelector('#model').dataset.jacket); await sleep(900); await start();
    await cap('4 · The suit builder: choose a jacket …', 1200); await click('#tab-jacket', 300); await click(`.sw[data-code="${checks[2].code}"]`, 1500);
    await cap('… choose trousers separately …', 400); await click('#tab-trousers', 300); await click(`.sw[data-code="${grey.code}"]`, 1600);
    await cap('… then change only the jacket. The trousers stay, and the picture updates at once.', 400); await click('#tab-jacket', 300);
    for (const c of [NEW, checks[checks.length - 1], checks[1]]) await click(`.sw[data-code="${c.code}"]`, 1400);
    if (await p.locator('#tabs').isVisible()) { await cap('Style options.', 200); await click('#tab-style', 800); const n = await p.locator('#view-style .opt').count(); for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 3))) await click(`#view-style .opt >> nth=${i}`, 1000); await click('#tab-fabric', 400); }
    await cap('Zoom in to judge the cloth.', 200); await click('#zoom', 2200); await click('#zoom', 700);
    await cap('Save the look, download it with the fabric details, or share it on WhatsApp.', 300); await click('#save', 1300); await click('#download', 1800);
  });
  await segment('5-phone', {}, async ({ p, cap, start }) => {
    await p.goto(U + 'index.html');
    await p.evaluate(u => { document.body.innerHTML = `<div style="display:flex;justify-content:center;padding-top:12px;background:#e4dfd4;height:100vh"><iframe id="ph" src="${u}" style="width:390px;height:726px;border:9px solid #1c1b19;border-radius:34px;background:#fff"></iframe></div><div id="cap"></div><div id="cur"></div>`; }, U + `builder.html?jacket=${checks[0].code}&trousers=${plain[2].code}`);
    const f = p.frameLocator('#ph'); await f.locator('.sw').first().waitFor(); await sleep(1500); await start();
    await cap('5 · The same tool on a tailor’s phone.', 1700);
    for (const [t, c] of [['jacket', checks[3]], ['trousers', grey], ['jacket', checks[5] || checks[0]]]) { await f.locator('#tab-' + t).click(); await sleep(400); const e = f.locator(`.sw[data-code="${c.code}"]`); await e.scrollIntoViewIfNeeded(); await sleep(350); await e.click(); await sleep(1400); }
    await cap('MONTLINO digital fabric library and suit builder – assessment prototype.', 2200);
  });
  await browser.close(); server.close();
  const parts = segments.map(s => { const o = path.join(TMP, s + '.mp4'); execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(TMP, s + '.txt'), '-vf', `fps=25,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`, '-c:v', 'libx264', '-crf', '21', '-preset', 'fast', o]); return `file '${o}'`; });
  fs.writeFileSync(path.join(TMP, 'all.txt'), parts.join('\n'));
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(TMP, 'all.txt'), '-c', 'copy', '-movflags', '+faststart', path.join(SITE, 'demo.mp4')]);
  console.log('site/demo.mp4', execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size', '-of', 'csv=p=0', path.join(SITE, 'demo.mp4')]).toString().trim());
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String(+execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(TMP, '1-pipeline.mp4')]) + 32), '-i', path.join(SITE, 'demo.mp4'), '-frames:v', '1', '-q:v', '4', path.join(SITE, 'demo-poster.jpg')]);
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
