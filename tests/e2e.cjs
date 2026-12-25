#!/usr/bin/env node
/* End-to-end checks in a real browser, desktop and phone.   node tests/e2e.cjs
 * Starts its own web server on a free port.  Exit code 1 if anything fails. */
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { execFileSync } = require('child_process');
const { chromium, devices } = require('playwright');
const ROOT = path.resolve(__dirname, '..'), SITE = path.join(ROOT, 'site');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'montlino-e2e-'));
const db = JSON.parse(fs.readFileSync(path.join(SITE, 'data/fabrics.json')));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.woff2': 'font/woff2' };
let failed = 0;
const ok = (name, cond, info = '') => { console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${info ? '  – ' + info : ''}`); if (!cond) failed++; };
const plainGrey = db.fabrics.find(f => f.category === 'Solid' && f.colour_family === 'Grey');
const checks = db.fabrics.filter(f => f.category !== 'Solid');
const [first, second] = [checks[0], checks[checks.length - 1]];

(async () => {
  const server = http.createServer((q, r) => {
    const f = path.join(SITE, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
    if (!f.startsWith(SITE) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  }).listen(0);
  const U = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch();
  const open = async (name, opt) => {
    const ctx = await browser.newContext({ acceptDownloads: true, ...opt }), page = await ctx.newPage(), errs = [];
    page.on('pageerror', e => errs.push(e.message));
    page.on('console', m => m.type() === 'error' && errs.push(m.text()));
    page.on('response', r => r.status() >= 400 && errs.push(r.status() + ' ' + r.url()));
    return { page, done: async () => { ok(`${name}: no errors in the console`, !errs.length, errs.slice(0, 2).join(' | ')); await ctx.close(); } };
  };
  const look = p => p.evaluate(() => { const c = document.querySelector('#model'); return [c.dataset.jacket, c.dataset.trousers]; });
  const until = (p, j, t) => p.waitForFunction(([j, t]) => { const d = document.querySelector('#model').dataset; return d.jacket === j && d.trousers === t; }, [j, t], { timeout: 15000 });
  const pick = async (p, part, code) => { await p.click(`#tab-${part}`); await p.click(`.sw[data-code="${code}"]`); };

  async function library(name, opt) {
    const { page: p, done } = await open(name, opt);
    await p.goto(U); await p.waitForSelector('.card');
    const codes = () => p.$$eval('.card', c => c.map(x => x.dataset.code));
    ok(`${name}: every fabric is listed`, (await codes()).length === Math.min(24, db.fabrics.length), `${(await codes()).length} cards`);
    for (const q of [first.code, first.code.toLowerCase().replace('-', '')]) {
      await p.fill('#q', q); await p.waitForTimeout(300);
      ok(`${name}: search “${q}” finds ${first.code}`, (await codes())[0] === first.code);
    }
    await p.fill('#q', first.collection); await p.waitForTimeout(300);
    ok(`${name}: search by collection code`, (await codes()).length === Math.min(24, db.fabrics.filter(f => f.collection === first.collection).length));
    await p.fill('#q', 'zzz'); await p.waitForTimeout(300);
    ok(`${name}: a search without results says so`, (await codes()).length === 0 && /no /i.test(await p.textContent('main')));
    await p.goto(U + '#' + first.code); await p.waitForSelector('dialog[open]');
    const t = (await p.textContent('dialog[open]')).replace(/\s+/g, ' ');      // the page uses non-breaking spaces
    ok(`${name}: detail shows code, name, composition`, [first.code, first.name, first.composition].every(x => t.includes(x)));
    const pdf = await p.request.get(U + db.collections[0].pdf);
    ok(`${name}: the collection PDF downloads`, pdf.ok() && (await pdf.body()).subarray(0, 5).toString() === '%PDF-');
    await done();
  }

  async function builder(name, opt) {
    const { page: p, done } = await open(name, opt);
    await p.goto(U + 'builder.html'); await p.waitForFunction(() => document.querySelector('#model').dataset.jacket, null, { timeout: 20000 });
    // the client's example: patterned jacket, plain grey trousers, then change only the jacket
    await pick(p, 'jacket', first.code); await pick(p, 'trousers', plainGrey.code); await until(p, first.code, plainGrey.code);
    const before = await p.evaluate(() => document.querySelector('#model').toDataURL('image/jpeg', .7).length);
    await p.click('#tab-jacket'); const t0 = Date.now();
    await p.click(`.sw[data-code="${second.code}"]`); await until(p, second.code, plainGrey.code);
    ok(`${name}: changing the jacket keeps the trousers`, String(await look(p)) === String([second.code, plainGrey.code]), `${Date.now() - t0} ms including the click`);
    ok(`${name}: the picture changed`, before !== await p.evaluate(() => document.querySelector('#model').toDataURL('image/jpeg', .7).length));
    const url = p.url();
    await p.click('#save'); await p.waitForTimeout(400);
    ok(`${name}: the look is saved on the device`, await p.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('montlino.looks') && JSON.parse(localStorage[k]).length === 1)));
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#download')]);
    const file = path.join(TMP, name.replace(/\W/g, '') + '.jpg'); await dl.saveAs(file);
    ok(`${name}: download is named after both fabrics`, dl.suggestedFilename().includes(second.code) && dl.suggestedFilename().includes(plainGrey.code), dl.suggestedFilename());
    await p.goto('about:blank'); await p.goto(url); await until(p, second.code, plainGrey.code);
    ok(`${name}: the link reopens the same look`, true);
    for (const w of name === 'phone' ? [390, 360] : [1360]) {
      await p.setViewportSize({ width: w, height: 780 }); await p.waitForTimeout(250);
      ok(`${name}: nothing sticks out at ${w}px`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await done();
    return file;
  }

  const desktop = { viewport: { width: 1360, height: 900 } }, phone = { ...devices['iPhone 13'] };
  try {
    const [, , file] = await Promise.all([library('desktop', desktop), library('phone', phone), builder('desktop', desktop), builder('phone', phone)]);
    // server-side twin must match what the customer downloaded
    const py = path.join(TMP, 'python.png');
    execFileSync('python3', [path.join(ROOT, 'pipeline/render_look.py'), '--jacket', second.code, '--trousers', plainGrey.code, '--out', py]);
    const diff = +execFileSync('python3', ['-c', `import cv2,sys,numpy as np
a=cv2.imread(sys.argv[1]);b=cv2.imread(sys.argv[2]);h,w=b.shape[:2]
a=cv2.resize(a,(w,int(a.shape[0]*w/a.shape[1])))[:h] if a.shape[1]!=w else a[:h]
g=lambda i:cv2.GaussianBlur(i,(0,0),1.5).astype(float)
print(np.abs(g(a)-g(b)).mean())`, file, py]).toString();
    ok('render_look.py matches the browser picture', diff < 2, `mean difference ${diff.toFixed(2)} of 255`);
  } catch (e) { ok('test run completed', false, e.message.split('\n')[0]); }
  await browser.close(); server.close(); fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll browser checks passed.'); process.exit(failed ? 1 : 0);
})();
