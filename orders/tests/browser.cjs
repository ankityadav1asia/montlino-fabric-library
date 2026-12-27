#!/usr/bin/env node
/* The order desk in a real browser, desktop and phone.   node orders/tests/browser.cjs
 * Plays every situation, then works by hand, then signs in to the server version. Exit code 1 if anything fails. */
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { chromium, devices } = require('playwright');
const SITE = path.resolve(__dirname, '../../site'), SHOTS = process.env.SHOTS;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
let failed = 0;
const ok = (name, cond, info = '') => { console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${info ? '  – ' + info : ''}`); if (!cond) failed++; };

(async () => {
  const site = http.createServer((q, r) => {
    const f = path.join(SITE, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
    if (!f.startsWith(SITE) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  }).listen(0);
  const U = `http://localhost:${site.address().port}/orders/`, browser = await chromium.launch();
  const open = async (name, opt, url) => {
    const ctx = await browser.newContext({ acceptDownloads: true, ...opt }), errs = [];
    await ctx.route('https://wa.me/**', r => r.fulfill({ body: 'whatsapp' }));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(e.message)); page.on('console', m => m.type() === 'error' && !/401/.test(m.text()) && errs.push(m.text())); page.on('dialog', d => d.accept());
    await page.goto(url || U);
    return { ctx, page, done: async () => { ok(`${name}: no errors in the console`, !errs.length, errs.slice(0, 2).join(' | ')); await ctx.close(); } };
  };
  const text = (p, s) => p.$eval(s, e => e.innerText.replace(/\s+/g, ' '));
  const EXPECT = {   // what must be on screen after the last step: chat, order desk
    full: [/Invoice MTL\/26-27\/0001|Invoice MTL/, /Final invoice MTL/], short: [/out of stock/, /Not enough stock/], duplicate: [/no/i, /Cancelled/], unclear: [/checking|order/i, /Approve and send PI/i],
    wrongref: [/HOLD LIFTED/, /verified|Mark as cut/i], usedref: [/already used/i, /already used/i], fail: [/PAYMENT TO VERIFY/, /Has the money arrived/], offline: [/stock/, /Approve and send PI/i], unpaid: [/expired|not paid|no longer/i, /The fabric is free again/]
  };

  // the three screen sizes run side by side
  await Promise.all([['desktop', { viewport: { width: 1366, height: 820 } }], ['small laptop', { viewport: { width: 1024, height: 700 } }], ['phone', { ...devices['iPhone 13'], deviceScaleFactor: 1 }]].map(async ([name, opt]) => {
    const { page: p, done } = await open(name, opt); await p.waitForSelector('#chats button');
    const phone = name === 'phone', pane = async x => { if (phone) await p.click(`button[data-pane=${x}]`); };
    for (const [id, [wa, desk]] of Object.entries(EXPECT)) {
      if (id === 'full') await p.click('[data-play=full]'); else await p.selectOption('#situation', id);
      for (let i = 0; i < 12; i++) { await p.waitForTimeout(80); const n = await p.$('[data-do=play-next]:not([disabled])'); if (!n) break; await n.click(); }
      await p.waitForSelector('.play [data-do=play-stop]');
      const a = await text(p, '#log'), active = await p.$eval('#chats [aria-pressed=true]', e => { const r = e.getBoundingClientRect(), b = document.querySelector('#chats').getBoundingClientRect(); return r.left >= b.left - 1 && r.right <= b.right + 1; });
      if (SHOTS) await p.screenshot({ path: `${SHOTS}/${name[0]}-${id}.png` });
      await pane('desk'); const b = await text(p, '#body');
      if (SHOTS && phone) await p.screenshot({ path: `${SHOTS}/p-${id}-desk.png`, fullPage: true });
      ok(`${name}: ${id}`, wa.test(a) && desk.test(b), wa.test(a) ? desk.test(b) ? '' : 'desk: ' + b.slice(0, 200) : 'chat: ' + a.slice(-200));
      if (!active) ok(`${name}: ${id}: the open chat is visible in the tabs`, false);
      await pane('wa'); await p.click('[data-do=play-stop]');
    }
    ok(`${name}: nothing sticks out sideways`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    // by hand
    await pane('desk'); await p.click('[data-tab=settings]'); await p.click('[data-do=reset]');
    await p.fill('[name=number]', '12345'); await p.click('[data-form=number] button'); ok(`${name}: a number without country code is refused`, /country code/.test(await text(p, '#toast')));
    await p.fill('[name=number]', '910000000099'); await p.click('[data-form=number] button'); await p.waitForSelector('a[href^="https://wa.me/910000000099"]');
    await p.click('[data-tab=sheet]'); await p.fill('[data-stock="WLS-02"]', '5'); await p.keyboard.press('Tab');
    await pane('wa'); await p.click('[data-chat=c2]'); await p.fill('#msg', 'WLS-02 4 mtr'); await p.click('#box button'); await pane('desk'); await p.click('[data-tab=orders]');
    await p.click('[data-act=edit]'); await p.fill('.edit [name=qty]', '6'); await p.click('.edit .btn'); await p.waitForTimeout(80); ok(`${name}: staff cannot reserve more than is free`, /only 5/.test(await text(p, '#toast')), await text(p, '#toast'));
    await p.fill('.edit [name=qty]', '4.5'); await p.click('.edit .btn'); await p.waitForSelector('[data-act=approvePI]');
    const [pop] = await Promise.all([p.waitForEvent('popup'), p.click('.btns [data-pdf]')]); await p.waitForTimeout(150); ok(`${name}: the PDF opens`, /^blob:|^about:blank|^$/.test(pop.url())); await pop.close().catch(() => {});
    await p.click('[data-act=approvePI]'); await p.fill('[data-form=reference] input', 'x'); await p.click('[data-form=reference] button'); await p.waitForTimeout(60); ok(`${name}: a wrong reference is refused`, !(await p.$('[data-form=verify]')));
    await p.fill('[data-form=reference] input', '426712345678'); await p.click('[data-form=reference] button'); await p.waitForSelector('[data-form=verify]');
    await p.click('[data-form=verify] .accent'); await p.click('[data-act=cut]'); await p.click('[data-act=invoice]'); await p.waitForSelector('.s-invoiced'); ok(`${name}: order finished by hand`, true);
    await p.reload(); await p.waitForSelector('#chats button'); await pane('desk'); ok(`${name}: still there after a reload`, /Final invoice/.test(await text(p, '#body')));

    // replies shared from the own WhatsApp
    await p.click('[data-tab=settings]'); await p.selectOption('[data-set=send]', 'share'); await pane('wa'); await p.click('[data-chat=c1]'); await p.fill('#msg', 'WLS-01 3 mtr'); await p.click('#box button'); await pane('desk'); await p.click('[data-tab=orders]'); await p.click('[data-act=approvePI]'); await pane('wa');
    await p.evaluate(() => { navigator.canShare = undefined; }); const [w] = await Promise.all([p.context().waitForEvent('page'), p.click('[data-share]')]); await p.waitForSelector('text=Shared by hand'); ok(`${name}: a reply is handed to WhatsApp`, /^https:\/\/wa\.me\/\?text=/.test(w.url()) || w.url() === 'about:blank', w.url().slice(0, 40)); await w.close();
    await done();
  }));

  // the rules page
  for (const [name, opt] of [['desktop', { viewport: { width: 1366, height: 820 } }], ['phone', { ...devices['iPhone 13'], deviceScaleFactor: 1 }]]) {
    const { page: p, done } = await open(name + ' rules page', opt, U + 'how.html'); if (SHOTS) await p.screenshot({ path: `${SHOTS}/how-${name[0]}.png`, fullPage: true });
    ok(`${name}: rules page fits`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelectorAll('h2').length > 4));
    const [v, i] = await Promise.all(['demo.mp4', 'demo-poster.jpg'].map(async x => (await p.request.get(U + x)).body())); ok(`${name}: the video and its picture are there`, v.subarray(4, 8).toString() === 'ftyp' && v.length < 25e6 && i.length > 1e4, `${(v.length / 1e6).toFixed(1)} MB`); await done();
  }

  // the server version with a password
  const { createApp } = await import('../server.mjs'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')), app = createApp({ env: { STAFF_PASSWORD: 'long-password' }, dataDir: dir, configFile: 'none' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  { const { page: p, done } = await open('server', { viewport: { width: 1366, height: 820 } }, `http://127.0.0.1:${app.server.address().port}/orders/`);
    await p.waitForSelector('#login[open]'); await p.fill('[name=name]', 'Asha'); await p.fill('[name=password]', 'wrong'); await p.click('#login button'); await p.waitForFunction(() => /Wrong/.test(document.querySelector('#login .err').textContent)); await p.fill('[name=password]', 'long-password'); await p.click('#login button');
    await p.waitForSelector('#chats button'); await p.fill('#msg', 'WLS-12 5 mtr'); await p.click('#box button'); await p.click('[data-act=approvePI]'); await p.waitForSelector('[data-share]'); if (SHOTS) await p.screenshot({ path: `${SHOTS}/server.png` });
    ok('server: staff member is named in the history', /Asha Approved/.test(await text(p, '.hist'))); ok('server: connections are shown', /Server version.*test data/.test(await text(p, '#bar'))); await done(); }
  app.close(); fs.rmSync(dir, { recursive: true }); await browser.close(); site.close();
  console.log(failed ? `\n${failed} failed` : '\nAll passed'); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
