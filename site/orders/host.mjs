/* Where the order desk runs: inside this browser (demo) or on the server (live). The screen talks to both in the same way. */
import { OrderDesk, emptyState } from './engine/engine.mjs';
import { DemoSheet } from './engine/stock.mjs';

const json = async u => { const r = await fetch(u, { cache: 'no-cache' }); if (!r.ok) throw new Error(`Could not load ${u} (${r.status}).`); return r.json(); };
const KEY = 'montlino-orders-v1';

export async function openHost(onChange) {
  const [{ mode }, db] = await Promise.all([json('mode.json'), json('../data/fabrics.json')]);
  const fabrics = db.fabrics.map(({ code, name, images, weave, category }) => ({ code, name, weave, category, thumb: '../' + images.thumb }));
  return mode === 'server' ? serverHost(fabrics, onChange) : demoHost(fabrics, db.contact?.whatsapp_number, onChange);
}

/* ---------- demo ---------- */
async function demoHost(fabrics, number, onChange) {
  const demo = await json('data/demo.json');
  const fresh = () => ({ state: emptyState(), sheet: { rows: Object.entries(demo.stock).map(([code, [stock, rate]]) => ({ code, stock, rate })), holds: {}, orders: {} }, lab: { offset: 0, fail: '', offline: false } });
  let box, desk;
  try { box = JSON.parse(localStorage.getItem(KEY)); } catch { /* private window: runs without saving */ }
  if (box?.state?.v !== 1) box = fresh();
  const store = () => { try { localStorage.setItem(KEY, JSON.stringify(box)); } catch { /* full or blocked */ } };
  const start = () => {
    demo.company.phone = box.number || number ? '+' + (box.number || number) : '';
    desk = new OrderDesk({
      company: demo.company, customers: demo.customers, fabrics, state: box.state, sheet: new DemoSheet(box.sheet, { offline: () => box.lab.offline }),
      transport: { send: async x => { if (box.lab.fail && box.lab.fail === x.chat) throw new Error('WhatsApp did not accept the message.'); return { status: box.state.settings.send === 'share' ? 'share' : 'delivered' }; } },
      now: () => Date.now() + box.lab.offset, save: () => { store(); onChange(); }
    });
    box.state = desk.state;
  };
  start();
  setInterval(() => desk.tick(), 4000);
  const who = { accounts: 'Accounts', cutting: 'Cutting' };
  const h = {
    mode: 'demo', fabrics, company: demo.company, customers: demo.customers,
    get state() { return box.state; }, get lab() { return box.lab; }, get number() { return box.number || number || ''; },
    get rows() { const s = new DemoSheet(box.sheet); return box.sheet.rows.map(r => ({ ...r, reserved: s.held(r.code) })); },
    get sheetOrders() { return Object.values(box.sheet.orders); },
    now: () => desk.now(), sum: o => desk.sum(o), due: o => desk.due(o), checks: o => desk.checks(o),
    receive: (chat, text) => desk.receive({ chat, text, from: who[chat] || demo.customers.find(c => c.id === chat)?.name, role: who[chat] ? 'staff' : 'customer' }),
    act: (name, id, args, by) => desk.act(name, id, by || 'Staff', args), setting: (k, v) => desk.setting(k, v),
    resend: id => desk.resend(id), markSent: id => desk.markSent(id), donePerson: id => desk.donePerson(id),
    stock: async (code, value) => { box.sheet.rows.find(r => r.code === code).stock = value; store(); onChange(); },
    setNumber: async n => { box.number = n; start(); store(); onChange(); },
    demo: async o => { Object.assign(box.lab, o); store(); onChange(); },
    skip: async ms => { box.lab.offset += ms; await desk.tick(); store(); onChange(); },
    reset: async () => { const n = box.number, send = box.state.settings.send; box = fresh(); box.number = n; box.state.settings.send = send; start(); store(); onChange(); },
    last: () => Object.values(box.state.orders).pop(), failed: () => box.state.messages.findLast(x => x.status === 'failed')
  };
  return h;
}

/* ---------- live ---------- */
async function serverHost(fabrics, onChange) {
  const view = {};
  const call = async (path, body) => {
    const r = await fetch('../api/' + path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { const e = new Error('Please sign in.'); e.login = true; throw e; }
    if (!r.ok) throw new Error(d.error || `The server answered ${r.status}.`);
    return d;
  };
  const load = async () => { const d = await call('state'); const changed = d.version !== view.version; Object.assign(view, d); view.offline = false; if (changed) onChange(); };
  const send = async (path, body) => { await call(path, body); await load(); };
  // same arithmetic as the server, for display only
  const calc = () => new OrderDesk({ company: view.company, customers: view.customers, fabrics, state: view.state });
  const h = {
    mode: 'server', fabrics, get company() { return view.company; }, get customers() { return view.customers; }, get state() { return view.state; },
    get rows() { return view.rows || []; }, get sheetOrders() { return null; }, get number() { return view.number || ''; }, get info() { return view.info; }, lab: {},
    now: () => Date.now(), sum: o => calc().sum(o), due: o => calc().due(o), checks: o => calc().checks(o),
    receive: (chat, text) => send('receive', { chat, text }), act: (name, id, args) => send('act', { name, id, args }), setting: (key, value) => send('setting', { key, value }),
    resend: id => send('resend', { id }), markSent: id => send('sent', { id }), donePerson: id => send('person', { id }),
    login: async (name, password) => { await call('login', { name, password }); await load(); }
  };
  h.poll = () => setInterval(() => load().catch(e => { if (!e.login && !view.offline) { view.offline = true; onChange(e); } }), 3000);
  try { await load(); } catch (e) { if (!e.login) throw e; h.needsLogin = true; }
  return h;
}
