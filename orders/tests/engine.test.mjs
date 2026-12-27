/* The rules of the order desk.   node --test "orders/tests/*.test.mjs" */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OrderDesk } from '../../site/orders/engine/engine.mjs';
import { DemoSheet } from '../../site/orders/engine/stock.mjs';
import { parse } from '../../site/orders/engine/parse.mjs';
import { totals, inWords, finYear } from '../../site/orders/engine/money.mjs';
import { makePdf } from '../../site/orders/engine/documents.mjs';

const load = p => JSON.parse(fs.readFileSync(new URL('../../site/' + p, import.meta.url)));
const fabrics = load('data/fabrics.json').fabrics, demo = load('orders/data/demo.json');
const HOUR = 3600e3;

function setup(settings = {}) {
  const w = { t: Date.UTC(2026, 11, 27, 5), offline: false, fail: null, sent: [] };
  w.data = { rows: Object.entries(demo.stock).map(([code, [stock, rate]]) => ({ code, stock, rate })) };
  w.sheet = new DemoSheet(w.data, { offline: () => w.offline });
  w.desk = new OrderDesk({ company: demo.company, customers: demo.customers, fabrics, sheet: w.sheet, now: () => w.t,
    transport: { send: async x => { const e = w.fail?.(x); if (e) throw e; w.sent.push(x); return { status: 'sent', wamid: 'out-' + x.id }; } } });
  Object.assign(w.desk.state.settings, settings);
  w.in = (chat, text, o = {}) => w.desk.receive({ chat, text, from: chat, role: ['accounts', 'cutting'].includes(chat) ? 'staff' : 'customer', ...o });
  w.last = () => Object.values(w.desk.state.orders).at(-1);
  w.to = chat => w.sent.filter(x => x.chat === chat);
  w.act = (name, args, id) => w.desk.act(name, id || w.last().id, 'Asha', args);
  w.free = async code => { const r = (await w.sheet.list()).find(x => x.code === code); return Math.round((r.stock - r.reserved) * 100) / 100; };
  w.order = async (chat, text) => { await w.in(chat, text); await w.act('approvePI'); return w.last(); };
  w.later = async ms => { w.t += ms; await w.desk.tick(); };
  return w;
}
const items = t => Object.fromEntries(parse(t, fabrics).items.map(i => [i.code, i.qty]));
const kinds = t => parse(t, fabrics).problems.map(p => `${p.type}:${p.code || ''}`);

test('reads codes and metres in the ways people write them', () => {
  const same = { 'WLS-12': 5, 'WLS-03': 3.5 };
  for (const t of ['WLS-12 5 mtr, WLS-03 3.5m bhej do', 'wls12 - 5\nwls 3 - 3.5', '5 mtr WLS-12, 3.5 mtr WLS-03', 'WLS-12\n5 mtr\nWLS-03\n3.5 mtr', 'WLS-12 5m WLS-03 3.5m', '5m WLS-12 3.5m WLS-03', 'WLS-12, 5, WLS-03, 3.5', 'WLS-12: 5\nWLS-03: 3.5\nTotal 8.5', 'WLS-12 5m aur WLS-O3 saadhe teen meter', 'WLS-12 ५ मीटर, WLS-03 3.5', 'WLS-12 x 5 @1650, WLS-03 3.5 kal 5 baje tak'])
    assert.deepEqual(items(t), same, t);
  assert.deepEqual(items('WLS-17 aur WLS-18 dono 4-4 meter'), { 'WLS-17': 4, 'WLS-18': 4 });
  assert.deepEqual(items('WLS-17, WLS-18, WLS-19 sab 3 mtr'), { 'WLS-17': 3, 'WLS-18': 3, 'WLS-19': 3 });
  assert.deepEqual(items('WLS-12 5m, WLS-12 3m'), { 'WLS-12': 8 });
});
test('asks instead of guessing when a line can be read in two ways', () => {
  assert.deepEqual(kinds('WLS-12 4-5 mtr'), ['unclear:WLS-12']);
  assert.deepEqual(kinds('WLS 12, 14, 16 - 3 mtr each'), ['unclear:WLS-12']);
  assert.deepEqual(kinds('WLS-12 2 1/2 mtr'), ['unclear:WLS-12']);
  assert.deepEqual(kinds('WLS-12 5 yards'), ['unit:WLS-12']);
  assert.deepEqual(kinds('2 suits WLS-12'), ['unit:WLS-12']);
  assert.deepEqual(kinds('WLS-99 4 mtr aur WLS-05'), ['unknown:WLS-99', 'metres:WLS-05']);
  assert.deepEqual(kinds('WLS-125 mtr'), ['unknown:WLS-125']);
  assert.equal(parse('5 mtr sand dune bhej do', fabrics).problems[0].suggest.length, 3);
});
test('tells orders, payments, questions and small talk apart', () => {
  const k = t => parse(t, fabrics).kind;
  for (const t of ['Good morning ji', 'payment kal karunga', 'ok', '919812345678', 'call me on 9812345678']) assert.equal(k(t), 'other', t);
  for (const t of ['UTR 426712345678', 'paid Rs 45,000 ref no 426712345678', '426712345678', 'NEFT HDFCN52026122712', 'payment done']) assert.equal(k(t), 'payment', t);
  assert.equal(k('WLS-12 5 mtr nahi chahiye, cancel'), 'cancel');
  assert.equal(k('WLS-12 available hai?'), 'enquiry');
  const p = parse('paid Rs 45,000 ref no 426712345678 for PI/26-27/0003', fabrics);
  assert.deepEqual([p.ref, p.amount, p.pi], ['426712345678', 45000, 'PI/26-27/0003']);
});

test('money: GST by state, rounding, words, financial year', () => {
  const l = [{ code: 'A', qty: 3.3, rate: 1455.55 }];
  const igst = totals(l, { gstPercent: 5, sameState: false }), local = totals(l, { gstPercent: 5, sameState: true });
  assert.equal(igst.sub, 480332); assert.equal(igst.tax.length, 1); assert.equal(local.tax.length, 2);
  for (const t of [igst, local]) { assert.equal(t.total % 100, 0); assert.equal(t.sub + t.tax.reduce((s, x) => s + x.amount, 0) + t.roundOff, t.total); }
  assert.equal(inWords(1800800), 'Rupees Eighteen Thousand Eight Only');
  assert.equal(inWords(12345678950), 'Rupees Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine and Fifty Paise Only');
  assert.equal(finYear(Date.UTC(2027, 2, 31, 18, 29)), '26-27'); assert.equal(finYear(Date.UTC(2027, 2, 31, 18, 30)), '27-28');   // midnight in India
});

test('full order: WhatsApp to final invoice', async () => {
  const w = setup();
  await w.in('c1', 'WLS-12 5 mtr, WLS-03 3.5m bhej do');
  assert.equal(w.last().stage, 'draft'); assert.equal(await w.free('WLS-12'), 35);
  assert.equal(w.to('c1').length, 0, 'nothing goes out before approval');
  await w.act('approvePI');
  assert.equal(w.last().piNo, 'PI/26-27/0001'); assert.equal(w.to('c1')[0].doc, 'pi');
  await w.in('c1', 'UTR 426712345678');
  assert.equal(w.to('accounts').length, 1); assert.equal(w.to('cutting').length, 1);
  for (const x of ['Kanha Tailors', 'PI/26-27/0001', '426712345678']) assert.ok(w.to('accounts')[0].text.includes(x));
  assert.match(w.to('cutting')[0].text, /still checking/);
  await assert.rejects(w.act('invoice'), /Not ready/);
  await w.in('accounts', 'OK PI/26-27/0001'); await w.in('cutting', 'CUT PI/26-27/0001');
  assert.equal(w.data.rows.find(r => r.code === 'WLS-12').stock, 35);
  await w.act('invoice');
  assert.equal(w.last().invoiceNo, 'MTL/26-27/0001'); assert.equal(w.to('c1').at(-1).doc, 'invoice');
  await assert.rejects(w.act('invoice'), /already/);
  assert.equal(w.data.orders['ORD-0001'].Status, 'Invoiced');
  for (const k of ['pi', 'invoice']) { const b = Buffer.from(makePdf(k, w.last(), demo.customers[0], demo.company)); assert.equal(b.subarray(0, 5).toString(), '%PDF-'); }
});

test('not enough stock: nothing reserved, customer chooses', async () => {
  const w = setup();
  await w.in('c2', 'WLS-15 8 mtr\nWLS-07 4 mtr');
  assert.equal(w.last().stage, 'short'); assert.equal(await w.free('WLS-07'), 47);
  await w.in('c2', '1');
  assert.deepEqual(w.last().items.map(i => i.qty), [3, 4]); assert.equal(w.last().stage, 'draft');
  await w.in('c3', 'WLS-15 2 mtr'); assert.match(w.to('c3').at(-1).text, /out of stock/);
  await w.in('c3', '2'); assert.equal(w.last().stage, 'cancelled');
});
test('two orders for the last metres at the same second: only one gets them', async () => {
  const w = setup();
  await Promise.all([w.in('c1', 'WLS-24 4 mtr'), w.in('c2', 'WLS-24 4 mtr')]);
  assert.deepEqual(Object.values(w.desk.state.orders).map(o => o.stage).sort(), ['draft', 'short']);
});

test('duplicates: same delivery ignored, same order questioned', async () => {
  const w = setup();
  await w.in('c3', 'WLS-18 6 mtr', { wamid: 'x1' }); await w.in('c3', 'WLS-18 6 mtr', { wamid: 'x1' });
  assert.equal(Object.keys(w.desk.state.orders).length, 1);
  await w.in('c3', 'wls 18 - 6m', { wamid: 'x2' });
  assert.equal(w.last().stage, 'duplicate'); assert.equal(await w.free('WLS-18'), 44);
  await w.in('c3', 'no'); assert.equal(w.last().stage, 'cancelled'); assert.equal(await w.free('WLS-18'), 44);
  await w.in('c3', 'WLS-18 6m'); await w.in('c3', 'yes'); assert.equal(w.last().stage, 'draft'); assert.equal(await w.free('WLS-18'), 38);
  await w.in('c1', 'WLS-18 6m'); assert.equal(w.last().stage, 'draft', 'another customer may order the same');
});

test('unclear order is completed by the answer, or handed to a person', async () => {
  const w = setup();
  await w.in('c1', 'WLS-08 4 mtr, WLS-99 3 mtr aur WLS-05'); assert.equal(w.last().stage, 'question');
  await w.in('c1', 'sorry WLS-10 3 mtr, aur WLS-05 dhai meter');
  assert.deepEqual(w.last().items.map(i => [i.code, i.qty]), [['WLS-08', 4], ['WLS-10', 3], ['WLS-05', 2.5]]); assert.equal(w.last().stage, 'draft');
  await w.in('c2', 'WLS-01'); await w.in('c2', '6 mtr'); assert.deepEqual(w.last().items.map(i => i.qty), [6]);
  await w.in('c3', 'WLS-98 2 mtr'); await w.in('c3', 'WLS-97 2 mtr'); assert.deepEqual(w.last().problems.map(p => p.code), ['WLS-97']);
  await w.in('c3', 'WLS-96 2 mtr'); assert.equal(w.desk.state.people.length, 1);
});

test('payment not found: cutting is stopped, then released', async () => {
  const w = setup(); await w.order('c2', 'WLS-17 7 mtr'); await w.in('c2', 'ref no 426700000001');
  await w.in('accounts', 'NO PI/26-27/0001');
  assert.match(w.to('cutting').at(-1).text, /^HOLD/); assert.equal(w.last().stage, 'pi_sent');
  await w.in('cutting', 'CUT PI/26-27/0001'); assert.match(w.to('cutting').at(-1).text, /ON HOLD/); assert.equal(w.last().cutting.status, 'hold');
  await w.in('c2', 'UTR 426700000002'); assert.equal(w.to('accounts').length, 2);
  await w.in('accounts', 'ok 1'); assert.match(w.to('cutting').at(-1).text, /^HOLD LIFTED/);
});
test('a plain "ok" in the Accounts group verifies nothing', async () => {
  const w = setup(); await w.order('c2', 'WLS-17 7 mtr'); await w.in('c2', 'ref no 426700000001');
  for (const t of ['ok', 'Ok thanks', 'no', 'received?']) await w.in('accounts', t);
  assert.equal(w.last().stage, 'paid');
});
test('used reference or wrong amount: Accounts warned, Cutting not told yet', async () => {
  const w = setup(); await w.order('c3', 'WLS-04 5 mtr'); await w.in('c3', 'UTR 426700000001');
  await w.order('c3', 'WLS-19 5 mtr'); await w.in('c3', 'UTR 426700000001 for PI/26-27/0002');
  assert.match(w.to('accounts').at(-1).text, /already used for PI\/26-27\/0001/); assert.equal(w.to('cutting').length, 1);
  await w.act('verify'); assert.equal(w.to('cutting').length, 2);
  await w.order('c1', 'WLS-01 5 mtr'); await w.in('c1', 'paid Rs 5,000 utr 426700000009'); assert.equal(w.to('cutting').length, 2);
  await w.in('accounts', 'OK PI/26-27/0003'); assert.match(w.to('accounts').at(-1).text, /How much arrived/); assert.equal(w.last().stage, 'paid');
  await w.in('accounts', 'OK PI/26-27/0003 Rs 5000'); assert.equal(w.last().payment.status, 'part'); assert.equal(w.last().stage, 'pi_sent');
  await w.in('c1', 'UTR 426700000010'); await w.act('verify', { amount: 9000 }); assert.equal(w.last().payment.status, 'verified'); assert.equal(w.to('cutting').length, 3); assert.match(w.desk.state.people.at(-1).why, /more than due/);
});
test('same reference sent twice notifies nobody twice; two open PIs are told apart', async () => {
  const w = setup(); await w.order('c1', 'WLS-01 5 mtr'); await w.in('c1', 'UTR 426700000001'); await w.in('c1', 'UTR 426700000001');
  assert.equal(w.to('accounts').length, 1); assert.equal(w.to('cutting').length, 1);
  await w.order('c2', 'WLS-01 5 mtr'); await w.order('c2', 'WLS-02 6 mtr');
  await w.in('c2', 'UTR 426700000002'); assert.match(w.to('c2').at(-1).text, /Which PI/);
  await w.in('c2', 'PI/26-27/0002'); assert.equal(w.desk.state.orders['ORD-0002'].stage, 'paid');
});
test('cutting after Accounts, when that rule is chosen', async () => {
  const w = setup({ cuttingOn: 'verified' }); await w.order('c1', 'WLS-01 5 mtr'); await w.in('c1', 'UTR 426700000001');
  assert.equal(w.to('cutting').length, 0); await w.act('verify'); assert.match(w.to('cutting')[0].text, /verified by Accounts/);
});
test('automatic PI and invoice, when those rules are chosen', async () => {
  const w = setup({ approvePI: false, approveInvoice: false });
  await w.in('c1', 'WLS-01 5 mtr'); assert.equal(w.last().stage, 'pi_sent');
  await w.in('c1', 'UTR 426700000001'); await w.in('cutting', 'cut 1'); await w.in('accounts', 'ok 1'); assert.equal(w.last().stage, 'invoiced');
  await w.in('c2', 'WLS-08 5'); assert.equal(w.last().stage, 'draft', 'a line under "Worth a look" still waits for staff');
});

test('failed message: retried, reported, sent again once', async () => {
  const w = setup(); w.fail = x => x.chat === 'accounts' && new Error('down');
  await w.order('c1', 'WLS-13 6 mtr'); await w.in('c1', 'UTR 426700000001');
  const x = w.desk.state.messages.find(y => y.chat === 'accounts'); assert.equal(x.status, 'queued'); assert.equal(w.to('cutting').length, 1, 'other groups are not held up');
  for (const min of [1, 3, 11]) await w.later(min * 60e3);
  assert.equal(x.status, 'failed'); assert.equal(x.tries, 4);
  w.fail = null; await w.later(HOUR); assert.equal(w.to('accounts').length, 0);
  await w.desk.resend(x.id); assert.equal(w.to('accounts').length, 1);
});
test('unconfirmed message is never sent blindly a second time', async () => {
  const w = setup(); w.fail = x => x.chat === 'accounts' && Object.assign(new Error('timeout'), { unconfirmed: true });
  await w.order('c1', 'WLS-13 6 mtr'); await w.in('c1', 'UTR 426700000001'); w.fail = null;
  const x = w.desk.state.messages.find(y => y.chat === 'accounts');
  await w.later(60e3); assert.equal(x.tries, 1);
  await w.desk.report({ ref: x.id, wamid: 'late', status: 'delivered' }); assert.equal(x.status, 'delivered');
});
test('Google Sheet offline: order waits, then continues by itself', async () => {
  const w = setup(); w.offline = true; await w.in('c2', 'WLS-21 4 mtr');
  assert.equal(w.last().stage, 'sheet'); assert.match(w.to('c2')[0].text, /checking stock/);
  await w.later(31e3); assert.equal(w.last().stage, 'sheet'); assert.equal(w.to('c2').length, 1);
  w.offline = false; await w.later(3 * 60e3); assert.equal(w.last().stage, 'draft');
  await w.act('approvePI'); await w.in('c2', 'UTR 426700000001'); await w.act('verify'); w.offline = true; await w.act('cut');
  await assert.rejects(w.act('invoice'), /stock/); for (let i = 0; i < 60; i++) await w.later(5000);
  assert.equal(w.desk.state.log.filter(l => /could not be updated/.test(l.what)).length, 1, 'an outage does not fill the history');
  w.offline = false; await w.later(31e3); assert.equal(w.data.rows.find(r => r.code === 'WLS-21').stock, 22);
  await w.act('invoice'); assert.equal(w.data.orders['ORD-0001'].Status, 'Invoiced');
});
test('unpaid PI expires and frees the fabric; cancel does too', async () => {
  const w = setup(); await w.order('c1', 'WLS-10 9 mtr'); assert.equal(await w.free('WLS-10'), 9);
  await w.later(25 * HOUR); assert.equal(w.last().stage, 'expired'); assert.equal(await w.free('WLS-10'), 18);
  await w.order('c1', 'WLS-10 4 mtr'); await w.in('c1', 'cancel'); assert.equal(w.last().stage, 'cancelled'); assert.equal(await w.free('WLS-10'), 18);
  await w.order('c1', 'WLS-10 5 mtr'); await w.in('c1', 'UTR 426700000001'); await w.in('c1', 'cancel order'); assert.equal(w.last().stage, 'paid', 'after paying, a person decides');
  await w.act('cancel'); assert.match(w.to('cutting').at(-1).text, /^CANCELLED/);
});
test('staff edit: rechecked against the sheet, never above free stock', async () => {
  const w = setup(); await w.in('c1', 'WLS-24 5 mtr');
  await assert.rejects(w.act('edit', { items: [{ code: 'WLS-24', qty: 7 }] }), /only 6/); assert.equal(await w.free('WLS-24'), 1);
  await w.act('edit', { items: [{ code: 'WLS-24', qty: 6 }] }); assert.equal(await w.free('WLS-24'), 0); assert.equal(w.last().stage, 'draft');
});
test('stock question gets an answer and can become an order; staff messages are not orders', async () => {
  const w = setup(); await w.in('c1', 'WLS-15 2 mtr milega?'); assert.match(w.to('c1')[0].text, /2\u00a0m available/);
  await w.in('c1', 'haan ji'); assert.equal(w.last().stage, 'draft');
  await w.in('c1', 'WLS-01 5 mtr', { role: 'staff' }); assert.equal(Object.keys(w.desk.state.orders).length, 1);
});
test('state survives a restart', async () => {
  const w = setup(); await w.order('c1', 'WLS-01 5 mtr');
  const again = new OrderDesk({ company: demo.company, customers: demo.customers, fabrics, sheet: w.sheet, now: () => w.t, state: JSON.parse(JSON.stringify(w.desk.state)), transport: { send: async () => ({}) } });
  await again.receive({ chat: 'c1', from: 'c1', text: 'UTR 426700000001' }); assert.equal(again.state.orders['ORD-0001'].stage, 'paid');
});
