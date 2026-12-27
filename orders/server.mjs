#!/usr/bin/env node
/* The order desk with a memory that is not a browser: receives WhatsApp messages, checks the Google Sheet, serves the staff screen.
 *   node orders/server.mjs          settings: orders/.env (keys) and orders/config.json (company, customers, groups)
 * Without any settings it starts with test data and sends nothing. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { OrderDesk, emptyState } from '../site/orders/engine/engine.mjs';
import { DemoSheet } from '../site/orders/engine/stock.mjs';
import { makePdf, fileName } from '../site/orders/engine/documents.mjs';
import { GoogleSheet, WhatsApp, signed, readWebhook } from './connect.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), SITE = path.resolve(HERE, '../site');
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.woff2': 'font/woff2' };
const digits = s => String(s || '').replace(/\D/g, '');

export function createApp({ env = process.env, dataDir = path.join(HERE, 'data'), configFile = path.join(HERE, 'config.json'), graph } = {}) {
  const demo = read(path.join(SITE, 'orders/data/demo.json')), cfg = fs.existsSync(configFile) ? read(configFile) : { company: demo.company, customers: demo.customers };
  const fabrics = read(path.join(SITE, 'data/fabrics.json')).fabrics;
  const api = Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID), sheetLive = Boolean(env.SHEET_URL && env.SHEET_TOKEN);
  const problems = [];
  if (api && !env.WHATSAPP_APP_SECRET) problems.push('WHATSAPP_APP_SECRET is missing: without it, anyone could send fake orders.');
  if (api && !env.WHATSAPP_VERIFY_TOKEN) problems.push('WHATSAPP_VERIFY_TOKEN is missing.');
  if ((api || sheetLive) && !env.STAFF_PASSWORD) problems.push('STAFF_PASSWORD is missing: the staff screen would be open to everyone.');
  if (env.STAFF_PASSWORD && env.STAFF_PASSWORD.length < 10) problems.push('STAFF_PASSWORD needs at least 10 characters.');
  if (api && !sheetLive) problems.push('SHEET_URL and SHEET_TOKEN are missing: real customers must not get answers from test stock.');
  if (api && !fs.existsSync(configFile)) problems.push('config.json is missing: copy config.example.json and fill it in.');
  if (problems.length) throw new Error('Cannot start:\n  - ' + problems.join('\n  - '));

  /* memory: one file, replaced in one move, so a power cut cannot leave half a file */
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'state.json'), box = fs.existsSync(file) ? read(file) : {};
  let version = Date.now();
  const save = () => { version++; fs.writeFileSync(file + '.new', JSON.stringify({ state: desk.state, sheet: demoData })); fs.renameSync(file + '.new', file); };
  const demoData = box.sheet || { rows: Object.entries(demo.stock).map(([code, [stock, rate]]) => ({ code, stock, rate })), holds: {}, orders: {} };
  const sheet = sheetLive ? new GoogleSheet(env.SHEET_URL, env.SHEET_TOKEN) : new DemoSheet(demoData);
  const company = { ...cfg.company, phone: cfg.company.phone || (env.WHATSAPP_NUMBER ? '+' + digits(env.WHATSAPP_NUMBER) : '') };

  /* who is who on WhatsApp */
  const chats = cfg.whatsapp || {}, to = {}, byGroup = {}, byNumber = {}, staff = new Set((chats.staff || []).map(digits));
  for (const [chat, c] of Object.entries({ ...Object.fromEntries(cfg.customers.map(x => [x.id, x.whatsapp || {}])), accounts: chats.accounts || {}, cutting: chats.cutting || {} })) {
    if (c.group) byGroup[c.group] = chat;
    (c.numbers || []).map(digits).forEach(n => { byNumber[n] = chat; if (['accounts', 'cutting'].includes(chat)) staff.add(n); });
    to[chat] = c.group ? [{ group: c.group }] : (c.numbers || []).map(digits).slice(0, ['accounts', 'cutting'].includes(chat) ? undefined : 1);
  }
  const allowed = { accounts: new Set((chats.accounts?.numbers || []).map(digits)), cutting: new Set((chats.cutting?.numbers || []).map(digits)) };

  const photo = code => { try { return new Uint8Array(fs.readFileSync(path.join(SITE, fabrics.find(f => f.code === code).images.thumb))); } catch { return null; } };
  const makeFile = x => { const o = desk.order(x.orderId); return { name: fileName(o, x.doc), bytes: makePdf(x.doc, o, desk.customer(o.customerId), company, Object.fromEntries(o.items.map(i => [i.code, photo(i.code)]))) }; };
  const transport = api
    ? new WhatsApp({ phoneId: env.WHATSAPP_PHONE_ID, token: env.WHATSAPP_TOKEN, version: env.WHATSAPP_API_VERSION || undefined, base: graph, to, makeFile, template: env.WHATSAPP_TEMPLATE ? { name: env.WHATSAPP_TEMPLATE, language: env.WHATSAPP_TEMPLATE_LANGUAGE || 'en' } : null })
    : { send: async () => ({ status: 'share' }) };
  const desk = new OrderDesk({ company, customers: cfg.customers, fabrics, sheet, transport, state: box.state || emptyState(), save, checkpoint: api ? save : undefined });
  desk.state.settings.send = api ? 'api' : 'share';

  /* Messages from WhatsApp are written to disk first, then answered with 200, then worked on. After a crash they are still here. */
  const inboxFile = path.join(dataDir, 'inbox.json'); let inbox = fs.existsSync(inboxFile) ? read(inboxFile) : [], working = null;
  const keepInbox = () => { fs.writeFileSync(inboxFile + '.new', JSON.stringify(inbox)); fs.renameSync(inboxFile + '.new', inboxFile); };
  const work = () => working ||= (async () => {
    while (inbox.length) {
      const j = inbox[0];
      try { await (j.status ? desk.report(j.status) : j.note ? desk.run(async () => desk.log(null, 'Order desk', j.note)) : desk.receive(j.message)); } catch (e) { console.error(new Date().toISOString(), e.message); }
      inbox.shift(); keepInbox();
    }
  })().finally(() => { working = null; if (inbox.length) work(); });
  work();

  /* staff sign-in */
  const sessions = new Map(), tries = new Map();
  const same = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());
  const who = q => { if (!env.STAFF_PASSWORD) return 'Staff'; const s = sessions.get(/(?:^|;\s*)desk=([\w-]+)/.exec(q.headers.cookie || '')?.[1]); return s && s.until > Date.now() ? s.name : null; };

  let rows = [], rowsAt = 0;
  const stockRows = async () => { if (!sheetLive || Date.now() - rowsAt > 20000) { rowsAt = Date.now(); try { rows = await sheet.list(); } catch { /* the last known rows stay on screen */ } } return rows; };

  const send = (r, code, body, type = 'application/json', head = {}) => { r.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', ...(type === 'application/json' ? { 'cache-control': 'no-store' } : {}), ...head }); r.end(type === 'application/json' ? JSON.stringify(body) : body); };
  const body = (q, max = 2e6) => new Promise((ok, no) => { const parts = []; let n = 0; q.on('data', d => { n += d.length; if (n > max) { no(Object.assign(new Error('Too large.'), { http: 413 })); q.destroy(); } else parts.push(d); }); q.on('end', () => ok(Buffer.concat(parts))); q.on('error', no); });

  async function webhook(q, r, url) {
    if (!api) return send(r, 404, { error: 'WhatsApp is not connected.' });
    if (q.method === 'GET') {                                               // Meta checks the address once, when it is entered
      const p = url.searchParams, ok = p.get('hub.mode') === 'subscribe' && same(p.get('hub.verify_token'), env.WHATSAPP_VERIFY_TOKEN);
      return ok ? send(r, 200, p.get('hub.challenge') || '', 'text/plain') : send(r, 403, { error: 'Wrong token.' });
    }
    const raw = await body(q);
    if (!signed(raw, q.headers['x-hub-signature-256'], env.WHATSAPP_APP_SECRET)) return send(r, 401, { error: 'Wrong signature.' });
    const ev = readWebhook(JSON.parse(raw), env.WHATSAPP_PHONE_ID);
    for (const m of ev.messages) {
      const from = digits(m.from), chat = (m.group ? byGroup[m.group] : byNumber[from]) || (m.group ? 'group ' + m.group : '+' + from);
      if (allowed[chat] && !allowed[chat].has(from)) inbox.push({ note: `Message in the ${chat} group from a number that is not on the list; ignored.` });
      else inbox.push({ message: { chat, from: m.name || '+' + from, role: staff.has(from) ? 'staff' : 'customer', text: m.text, wamid: m.wamid, media: m.media } });
    }
    ev.statuses.forEach(status => inbox.push({ status }));
    keepInbox(); send(r, 200, {}); work();
  }

  async function staffApi(q, r, name) {
    if (q.method === 'POST' && q.headers.origin && ![q.headers.host, q.headers['x-forwarded-host']].includes(q.headers.origin.replace(/^https?:\/\//, ''))) return send(r, 403, { error: 'Wrong origin.' });
    if (q.method === 'POST' && !String(q.headers['content-type']).startsWith('application/json')) return send(r, 415, { error: 'JSON only.' });
    const v = q.method === 'POST' ? JSON.parse((await body(q)).toString() || '{}') : {};
    if (name === 'login' && q.method === 'POST') {
      const near = q.socket.remoteAddress, ip = /^(::1$|(::ffff:)?(127|10|172|192)\.)/.test(near) ? String(q.headers['x-forwarded-for'] || near).split(',').pop().trim() : near, t = tries.get(ip) || { n: 0, at: 0 };
      if (t.n >= 8 && Date.now() - t.at < 10 * 60e3) return send(r, 429, { error: 'Too many tries. Please wait 10 minutes.' });
      if (!env.STAFF_PASSWORD || !same(v.password, env.STAFF_PASSWORD)) { tries.set(ip, { n: Date.now() - t.at < 10 * 60e3 ? t.n + 1 : 1, at: Date.now() }); return send(r, 401, { error: 'Wrong password.' }); }
      tries.delete(ip); const id = randomBytes(24).toString('base64url'); sessions.set(id, { name: String(v.name || 'Staff').slice(0, 40), until: Date.now() + 12 * 3600e3 });
      return send(r, 200, {}, 'application/json', { 'set-cookie': `desk=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${q.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
    }
    const by = who(q); if (!by) return send(r, 401, { error: 'Please sign in.' });
    if (name === 'state' && q.method === 'GET') return send(r, 200, { version, state: { ...desk.state, seen: {}, messages: desk.state.messages.slice(-800), log: desk.state.log.slice(-1500) }, rows: await stockRows(), company, customers: cfg.customers.map(({ whatsapp, ...c }) => c), number: digits(env.WHATSAPP_NUMBER), info: { whatsapp: api ? 'connected through the official API' : 'not connected, replies are shared by hand', sheet: sheetLive ? 'Google Sheet' : 'test data', assist: !api } });
    if (q.method !== 'POST') return send(r, 405, { error: 'Not possible.' });
    if (name === 'receive') { if (!desk.customer(v.chat) && !['accounts', 'cutting'].includes(v.chat)) throw new Error('Unknown chat.'); await desk.receive({ chat: v.chat, text: v.text, from: desk.customer(v.chat)?.name || by, role: desk.customer(v.chat) ? 'customer' : 'staff' }); }
    else if (name === 'act') await desk.act(v.name, v.id, by, v.args);
    else if (name === 'setting') { if (v.key === 'send') throw new Error('Set in .env.'); await desk.setting(v.key, v.value); }
    else if (name === 'resend') await desk.resend(v.id); else if (name === 'sent') await desk.markSent(v.id); else if (name === 'person') await desk.donePerson(v.id);
    else return send(r, 404, { error: 'Not found.' });
    rowsAt = 0; return send(r, 200, {});
  }

  const server = http.createServer(async (q, r) => {
    try {
      const url = new URL(q.url, 'http://x'), p = decodeURIComponent(url.pathname);
      if (p === '/webhook') return await webhook(q, r, url);
      if (p.startsWith('/api/')) return await staffApi(q, r, p.slice(5));
      if (p === '/orders/mode.json') return send(r, 200, { mode: 'server' });
      if (p === '/orders') return send(r, 302, '', 'text/plain', { location: '/orders/' });
      const f = path.join(SITE, p.endsWith('/') ? p + 'index.html' : p);
      if (!f.startsWith(SITE + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return send(r, 404, 'Not found', 'text/plain');
      const size = fs.statSync(f).size, part = /^bytes=(\d+)-(\d*)$/.exec(q.headers.range || ''), from = Number(part?.[1]), to = Math.min(size - 1, part?.[2] ? Number(part[2]) : size - 1);
      if (part && from <= to) { r.writeHead(206, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${size}`, 'content-length': to - from + 1 }); return void fs.createReadStream(f, { start: from, end: to }).pipe(r); }   // Safari plays video only this way
      r.writeHead(200, { 'accept-ranges': 'bytes', 'content-length': size, 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache', 'x-frame-options': 'SAMEORIGIN' }); fs.createReadStream(f).pipe(r);
    } catch (e) { if (!r.headersSent) send(r, e.http || (e instanceof SyntaxError ? 400 : 409), { error: e.message }); }
  });
  const timer = setInterval(() => desk.tick().catch(e => console.error(e)), 5000); timer.unref();
  return { server, desk, idle: async () => { while (working) await working; await desk.queue; }, close: () => { clearInterval(timer); server.close(); server.closeAllConnections?.(); }, info: `WhatsApp: ${api ? 'connected (Cloud API)' : 'not connected, nothing is sent'} · Stock: ${sheetLive ? 'Google Sheet' : 'test data'}` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const envFile = path.join(HERE, '.env'); if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const app = createApp(), port = Number(process.env.PORT) || 8090, host = process.env.HOST || '127.0.0.1';
    app.server.listen(port, host, () => console.log(`Order desk: http://localhost:${port}/orders/\n${app.info}`));
    app.server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. The order desk may already be running.` : e.message); process.exit(1); });
  } catch (e) { console.error(e.message); process.exit(1); }
}
