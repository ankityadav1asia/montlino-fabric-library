/* The live parts, against stand-ins: a pretend Meta API over real HTTP, and the real Code.gs on a pretend spreadsheet. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { createApp } from '../server.mjs';
import { signed } from '../connect.mjs';
import { fakeSheet, HEAD } from './fake-sheet.mjs';

const listen = s => new Promise(ok => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)));
const gather = q => new Promise(ok => { const p = []; q.on('data', d => p.push(d)); q.on('end', () => ok(Buffer.concat(p))); });
const stockTab = () => fakeSheet({ Stock: [HEAD.Stock, ['WLS-12', 'Tangerine', 40, '', '', 1650], ['wls-03 ', 'Sand', 10, '', '', 1450]], Holds: [HEAD.Holds], Orders: [HEAD.Orders] });

test('Code.gs: reserve, replace, release, consume, on a sheet without spare rows', () => {
  const f = stockTab(), call = (action, o) => JSON.parse(f.post({ token: 'secret', action, ...o }));
  assert.equal(JSON.parse(f.post({ token: 'nope', action: 'list' })).ok, false);
  assert.equal(JSON.parse(f.post('not json')).ok, false);
  const two = [{ code: 'WLS-12', qty: 5 }, { code: 'WLS-03', qty: 8 }];
  assert.equal(call('reserve', { id: 'A', items: two }).data.ok, true);
  const no = call('reserve', { id: 'B', items: [{ code: 'WLS-12', qty: 1 }, { code: 'WLS-03', qty: 3 }] }).data;
  assert.deepEqual([no.ok, no.lines[1].free], [false, 2]); assert.equal(call('list').data[0].reserved, 5, 'half an order is never reserved');
  assert.equal(call('reserve', { id: 'A', items: [{ code: 'WLS-03', qty: 10 }] }).data.ok, true, 'own reservation does not block a change');
  assert.deepEqual(call('list').data.map(r => r.reserved), [0, 10]);
  call('consume', { id: 'A' }); call('consume', { id: 'A' });
  assert.deepEqual(call('list').data.map(r => [r.stock, r.reserved]), [[40, 0], [0, 0]]);
  assert.equal(call('reserve', { id: 'C', items: [{ code: 'WLS-99', qty: 1 }] }).data.ok, false);
  call('saveOrder', { row: { Order: 'A', Customer: '=HYPERLINK("x")', Status: 'PI to approve' } }); call('saveOrder', { row: { Order: 'A', Customer: 'x', Status: 'Invoiced' } }); call('saveOrder', { row: { Order: 'B', Customer: '=1+1' } });
  assert.equal(f.sheets.Orders.v.length, 3); assert.equal(f.sheets.Orders.v[1][5], 'Invoiced'); assert.equal(f.sheets.Orders.v[2][2], "'=1+1");
  f.sheets.Stock.v[1][2] = 'forty'; assert.match(call('list').error, /not a number/);
});

async function live({ secret = 'app-secret' } = {}) {
  const w = { sent: [], fail: null, media: 0, sheet: stockTab(), down: false };
  const graph = http.createServer(async (q, r) => {
    const raw = await gather(q), end = (c, d) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(d)); };
    assert.equal(q.headers.authorization, 'Bearer tok');
    if (q.url.endsWith('/media')) { assert.ok(raw.includes('messaging_product') && raw.includes('application/pdf') && raw.includes('%PDF-')); return end(200, { id: 'media-' + ++w.media }); }
    const b = JSON.parse(raw), e = w.fail?.(b); if (e) return end(e.http, { error: e });
    w.sent.push(b); end(200, { messages: [{ id: 'wamid.' + w.sent.length }] });
  });
  const script = http.createServer(async (q, r) => {                       // Google answers a web app with a redirect to the result
    if (w.down) { r.writeHead(500); return r.end('<html>error</html>'); }
    if (q.method === 'POST') { w.out = w.sheet.post((await gather(q)).toString()); r.writeHead(302, { location: '/result' }); return r.end(); }
    r.end(w.out);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')), configFile = path.join(dir, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url)));
  cfg.customers[1].whatsapp = { group: 'grp-2', numbers: ['910000000002'] }; cfg.whatsapp.accounts.numbers.push('910000000012'); fs.writeFileSync(configFile, JSON.stringify(cfg));
  const options = { env: { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_ID: 'ph1', WHATSAPP_APP_SECRET: secret, WHATSAPP_VERIFY_TOKEN: 'word', STAFF_PASSWORD: 'long-password', SHEET_URL: await listen(script) + '/exec', SHEET_TOKEN: 'secret', WHATSAPP_TEMPLATE: 'order_notice', WHATSAPP_NUMBER: '+91 00000 00000' }, dataDir: path.join(dir, 'data'), configFile, graph: await listen(graph) };
  w.start = async () => { w.app = createApp(options); w.url = await listen(w.app.server); }; await w.start();
  let n = 0;
  w.hook = async (value, sig) => { const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'ph1' }, ...value } }] }] });
    const r = await fetch(w.url + '/webhook', { method: 'POST', body: raw, headers: { 'x-hub-signature-256': sig ?? 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } }); await w.app.idle(); return r.status; };
  w.msg = (from, body, o = {}) => w.hook({ messages: [{ id: 'in-' + ++n, from, type: 'text', text: { body }, ...o }] });
  w.login = async (password = 'long-password') => { const r = await fetch(w.url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Asha', password }) }); w.cookie = r.headers.get('set-cookie')?.split(';')[0]; return r.status; };
  w.api = async (p, b) => { const r = await fetch(w.url + '/api/' + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie: w.cookie || '' }, body: b && JSON.stringify(b) }); return { status: r.status, ...(await r.json()) }; };
  w.to = id => w.sent.filter(x => x.to === id); w.last = () => Object.values(w.app.desk.state.orders).at(-1);
  w.end = () => { w.app.close(); graph.close(); script.close(); graph.closeAllConnections(); script.closeAllConnections(); fs.rmSync(dir, { recursive: true }); };
  return w;
}

test('live order: signed webhook, Google Sheet, PDF upload, Accounts, Cutting, invoice', async t => {
  const w = await live(); t.after(w.end);
  assert.equal(await (await fetch(w.url + '/webhook?hub.mode=subscribe&hub.verify_token=word&hub.challenge=42')).text(), '42');
  assert.equal((await fetch(w.url + '/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=42')).status, 403);
  assert.equal(await w.hook({ messages: [{ id: 'z', from: '910000000001', type: 'text', text: { body: 'WLS-12 5 mtr' } }] }, 'sha256=00'), 401);
  assert.equal(Object.keys(w.app.desk.state.orders).length, 0);

  assert.equal(await w.msg('910000000001', 'WLS-12 5 mtr, WLS-03 3m bhej do'), 200);
  assert.equal(w.last().stage, 'draft'); assert.equal(w.sheet.sheets.Holds.v.length, 3);
  assert.equal((await w.api('state')).status, 401); assert.equal(await w.login('wrong'), 401); assert.equal(await w.login(), 200);
  const s = await w.api('state'); assert.equal(s.rows[0].reserved, 5); for (const k of ['"tok"', 'app-secret', 'long-password', '"secret"']) assert.ok(!JSON.stringify(s).includes(k), 'keys never reach the screen');
  assert.equal((await w.api('act', { name: 'approvePI', id: 'ORD-0001' })).status, 200);
  const pi = w.to('910000000001').at(-1); assert.deepEqual([pi.type, pi.document.id, pi.document.filename, pi.recipient_type], ['document', 'media-1', 'PI-26-27-0001.pdf', 'individual']);
  await w.msg('910000000001', 'UTR 426712345678');
  assert.equal(w.to('910000000011').length, 1); assert.equal(w.to('910000000012').length, 1); assert.equal(w.to('910000000021').length, 1);
  await w.msg('910000000001', 'OK PI/26-27/0001'); assert.equal(w.last().stage, 'paid', 'a customer cannot verify a payment');
  await w.msg('910000000011', 'OK PI/26-27/0001'); await w.msg('910000000021', 'CUT PI/26-27/0001');
  assert.equal((await w.api('act', { name: 'invoice', id: 'ORD-0001' })).status, 200);
  assert.equal(w.to('910000000001').at(-1).document.filename, 'MTL-26-27-0001.pdf');
  assert.equal(w.sheet.sheets.Stock.v[1][2], 35); assert.equal(w.sheet.sheets.Orders.v[1][5], 'Invoiced');
  assert.ok(w.app.desk.state.log.some(l => l.who === 'Asha'), 'the history names the person');
});
test('live: groups, strangers, message status, restart', async t => {
  const w = await live(); t.after(w.end);
  await w.msg('919999999999', 'WLS-12 2 mtr', { group_id: 'grp-2' }); assert.equal(w.last().customerId, 'c2');
  await w.msg('910000000031', 'WLS-12 9 mtr', { group_id: 'grp-2' }); assert.equal(Object.keys(w.app.desk.state.orders).length, 1, 'own staff in the group');
  await w.msg('918888888888', 'WLS-12 2 mtr'); assert.match(w.app.desk.state.people[0].why, /not in the customer list/); assert.equal(w.sent.length, 0);
  await w.app.desk.act('approvePI', 'ORD-0001'); assert.deepEqual([w.sent[0].to, w.sent[0].recipient_type], ['grp-2', 'group']);
  const x = w.app.desk.state.messages.find(m => m.doc); await w.hook({ statuses: [{ id: x.wamid, status: 'read', biz_opaque_callback_data: String(x.id) }] }); assert.equal(x.status, 'read');
  await w.hook({ statuses: [{ id: x.wamid, status: 'delivered' }] }); assert.equal(x.status, 'read', 'late news does not turn the clock back');
  w.app.close(); await w.start(); assert.equal(w.last().stage, 'pi_sent'); await w.msg('919999999999', 'UTR 426712345678', { group_id: 'grp-2' }); assert.equal(w.last().stage, 'paid');
});
test('live: one of two Accounts numbers fails; only that one is tried again. Template outside 24 hours', async t => {
  const w = await live(); t.after(w.end); await w.msg('910000000001', 'WLS-12 5 mtr'); await w.app.desk.act('approvePI', 'ORD-0001');
  w.fail = b => b.to === '910000000012' && { http: 500, message: 'busy' }; await w.msg('910000000001', 'UTR 426712345678');
  const x = w.app.desk.state.messages.find(m => m.chat === 'accounts'); assert.equal(x.status, 'queued'); assert.equal(w.to('910000000021').length, 1);
  w.fail = b => b.to === '910000000012' && b.type !== 'template' && { http: 400, code: 131047, message: 'Re-engagement message' };
  x.next = 0; await w.app.desk.tick(); assert.equal(x.status, 'sent'); assert.equal(w.to('910000000011').length, 1); assert.equal(w.to('910000000012')[0].template.name, 'order_notice'); assert.ok(!w.to('910000000012')[0].template.components[1].parameters[0].text.includes('\n'));
  const id = x.done['910000000012']; await w.hook({ statuses: [{ id, status: 'failed', biz_opaque_callback_data: String(x.id), errors: [{ title: 'Undeliverable' }] }] }); assert.equal(x.status, 'failed');
  await w.app.desk.resend(x.id); assert.equal(w.to('910000000011').length, 1); assert.equal(w.to('910000000012').length, 2);
});
test('live: Google Sheet down, order waits', async t => {
  const w = await live(); t.after(w.end); w.down = true; await w.msg('910000000001', 'WLS-12 5 mtr'); assert.equal(w.last().stage, 'sheet');
  w.down = false; w.last().retryAt = 0.5; await w.app.desk.tick(); assert.equal(w.last().stage, 'draft'); assert.equal(w.sheet.sheets.Orders.v.length, 2);
});
test('server: refuses to start half configured, keeps files inside the site, checks signatures', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')); t.after(() => fs.rmSync(dataDir, { recursive: true }));
  assert.throws(() => createApp({ env: { WHATSAPP_TOKEN: 'a', WHATSAPP_PHONE_ID: 'b' }, dataDir, configFile: 'none' }), /APP_SECRET[\s\S]*STAFF_PASSWORD[\s\S]*SHEET_URL/);
  const a = createApp({ env: {}, dataDir, configFile: 'none' }); t.after(a.close); const u = await listen(a.server);
  for (const p of ['/..%2forders/server.mjs', '/%2e%2e/package.json', '/orders/nothing']) assert.equal((await fetch(u + p)).status, 404, p);
  assert.deepEqual(await (await fetch(u + '/orders/mode.json')).json(), { mode: 'server' });
  const clip = await fetch(u + '/orders/demo.mp4', { headers: { range: 'bytes=4-7' } }); assert.equal(clip.status, 206); assert.equal(await clip.text(), 'ftyp');
  assert.equal((await fetch(u + '/api/act', { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await fetch(u + '/api/act', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: 'https://evil.example' } })).status, 403);
  assert.equal(signed(Buffer.from('a'), '', 's'), false);
});
