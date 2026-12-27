/* The order desk screen. All rules live in engine/; this file only shows the state and passes clicks on. */
import { openHost } from './host.mjs';
import { STAGES } from './engine/engine.mjs';
import { inr } from './engine/money.mjs';
import { makePdf, fileName, day, clock } from './engine/documents.mjs';
import { SCENARIOS, IDEAS } from './scenarios.mjs';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ui = { chat: 'c1', tab: 'orders', order: null, seen: {}, play: null, edit: null, draft: {} };
let h;
const rs = p => '₹' + inr(p, p % 100 !== 0);
const when = ts => (day(ts) === day(h.now()) ? '' : day(ts).slice(0, 6) + ', ') + clock(ts);
const toast = t => { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('on'), 4200); };
const guard = async fn => { try { return await fn(); } catch (e) { if (e.login) return login(); toast(e.message); } };
const orders = () => Object.values(h.state.orders);
const cust = id => h.customers.find(c => c.id === id);
const TODO = o => o.stage === 'draft' || o.stage === 'paid' || (o.stage === 'verified' && h.checks(o).every(c => c.ok)) || (o.stage === 'sheet' && !o.retryAt);
const chats = () => [...h.customers.map(c => ({ id: c.id, name: c.name.replace(' (demo)', ''), sub: c.city })), { id: 'accounts', name: 'Accounts', sub: 'Montlino group', own: 1 }, { id: 'cutting', name: 'Cutting', sub: 'Montlino group', own: 1 }];

/* ---------- PDFs ---------- */
const pics = {};
const picture = code => pics[code] ||= fetch(h.fabrics.find(f => f.code === code).thumb).then(r => r.ok ? r.arrayBuffer() : Promise.reject()).then(b => pics[code] = new Uint8Array(b)).catch(() => { delete pics[code]; });
async function pdfFile(o, kind) {
  await Promise.all(o.items.map(i => pics[i.code] instanceof Uint8Array ? 0 : picture(i.code)));
  return new File([makePdf(kind, o, cust(o.customerId), h.company, pics)], fileName(o, kind), { type: 'application/pdf' });
}
async function openPdf(o, kind) {
  const tab = window.open('', '_blank');                                   // opened first, or the browser blocks it
  const url = URL.createObjectURL(await pdfFile(o, kind));
  if (tab) tab.location = url; else save(url, fileName(o, kind));
}
const save = (url, name) => { const a = document.createElement('a'); a.href = url; a.download = name; a.click(); };

/* Hands the message and PDF to WhatsApp on this phone or computer; the person picks the group and presses send. */
async function share(x) {
  const o = h.state.orders[x.orderId], file = x.doc && o ? await pdfFile(o, x.doc) : null;
  if (file && navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], text: x.text }); } catch (e) { if (e.name === 'AbortError') return; throw e; } }
  else { if (file) save(URL.createObjectURL(file), file.name); window.open('https://wa.me/?text=' + encodeURIComponent(x.text), '_blank', 'noopener'); }
  await h.markSent(x.id);
}

/* ---------- top bar: situations ---------- */
function bar() {
  const p = ui.play, el = $('#bar');
  if (h.mode === 'server') {
    const i = h.info || {};
    el.innerHTML = `<p><b>Server version.</b> WhatsApp: ${esc(i.whatsapp)}. Stock: ${esc(i.sheet)}.</p>`; return;
  }
  if (p) {
    const s = SCENARIOS.find(x => x.id === p.id), end = p.at >= s.steps.length - 1;
    el.innerHTML = `<div class="play"><div class="play-t"><b>${esc(s.title)}</b><span>Step ${p.at + 1} of ${s.steps.length}</span></div><p aria-live="polite">${esc(s.steps[p.at].t)}</p>
      <div class="play-b">${end ? '<button class="btn" data-do="play-stop">Done</button>' : `<button class="btn accent" data-do="play-next" ${p.busy ? 'disabled' : ''}>Next step</button><button class="linkbtn" data-do="play-stop">Stop</button>`}</div></div>`;
    return;
  }
  el.innerHTML = `<p>Test data only, nothing is sent to anyone. Write as a customer in the WhatsApp panel, act as staff on the order desk, or step through a situation. <a href="how.html#video">Watch the video</a></p>
    <div class="od-act"><button class="btn accent" data-play="full">Show me a full order</button>
    <label class="pick"><span class="vh">Try a situation</span><select id="situation"><option value="">Try a situation…</option>${SCENARIOS.slice(1).map(s => `<option value="${s.id}">${esc(s.title)}</option>`).join('')}</select></label></div>`;
}
async function play(id) {
  if (orders().length && !ui.fromPlay && !confirm('This starts with a clean desk and clears the test orders on screen. Continue?')) { $('#situation') && ($('#situation').value = ''); return; }
  ui.fromPlay = true; await h.reset(); ui.seen = {}; ui.order = null; ui.edit = null; ui.play = { id, at: -1 };
  await next();
}
async function next() {
  const p = ui.play, s = SCENARIOS.find(x => x.id === p.id); if (p.busy) return;
  p.at++; p.busy = true; const step = s.steps[p.at];
  ui.chat = step.chat; ui.tab = 'orders'; pane('wa'); bar();
  if (step.do) await guard(() => step.do(h));
  ui.order = h.last()?.id || null; p.busy = false; render(true);
}

/* ---------- WhatsApp side ---------- */
const STATUS = x => ({
  delivered: '✓✓ Delivered', read: '✓✓ Read', sent: x.byHand ? '✓ Shared by hand' : '✓ Sent', share: 'Ready to share', unconfirmed: 'Waiting for WhatsApp to confirm',
  queued: x.tries ? `Not accepted. Next try ${clock(x.next)}` : 'Sending…', failed: 'Not delivered'
})[x.status];
function chat() {
  const all = h.state.messages, list = all.filter(x => x.chat === ui.chat).slice(-150), c = cust(ui.chat);
  ui.seen[ui.chat] = all.length ? all[all.length - 1].id : 0;
  const tab = x => { const n = all.filter(y => y.chat === x.id && y.id > (ui.seen[x.id] || 0)).length; return `<button data-chat="${x.id}" aria-pressed="${x.id === ui.chat}"><b>${esc(x.name)}</b><span>${esc(x.sub)}</span>${n ? `<i aria-label="${n} new">${n}</i>` : ''}</button>`; };
  const at = $('#chats div')?.scrollLeft || 0;
  $('#chats').innerHTML = `<div>${chats().filter(x => !x.own).map(tab).join('')}</div><div>${chats().filter(x => x.own).map(tab).join('')}</div>`; const row = $('#chats div'), on = row.querySelector('[aria-pressed=true]'); row.scrollLeft = at;
  if (on) { const l = on.offsetLeft - row.offsetLeft, r = l + on.offsetWidth; if (l < row.scrollLeft) row.scrollLeft = l; else if (r > row.scrollLeft + row.clientWidth) row.scrollLeft = r - row.clientWidth; }
  const lastFor = {}; list.forEach(x => { if (x.dir === 'out' && x.orderId) lastFor[x.orderId] = x.id; });
  $('#log').innerHTML = list.length ? list.map(x => {
    const o = h.state.orders[x.orderId], mine = x.dir === 'out';
    const quick = mine && o && lastFor[o.id] === x.id && (h.mode === 'demo' || x.status === 'share' || h.info?.assist)
      ? ui.chat === 'accounts' && o.stage === 'paid' ? [['OK', 'Payment received'], ['NO', 'Not found']] : ui.chat === 'cutting' && o.cutting.status === 'notified' ? [['CUT', 'Cutting finished']] : [] : [];
    return `<div class="m ${mine ? 'out' : 'in'}"><div class="b">${mine ? '' : `<em>${esc(x.from)}</em>`}<p>${esc(x.text)}</p>${x.doc && o ? `<button class="file" data-pdf="${o.id}:${x.doc}"><b>PDF</b><span>${esc(fileName(o, x.doc))}</span></button>` : ''}
      <small>${when(x.ts)}${mine ? ` · <span class="${x.status === 'failed' ? 'bad' : ''}">${STATUS(x)}</span>` : ''}</small></div>
      ${x.status === 'share' ? `<div class="q"><button data-share="${x.id}" class="btn sm accent">Share on WhatsApp</button><button data-sent="${x.id}" class="btn sm ghost">Mark as sent</button></div>` : ''}
      ${quick.length ? `<div class="q">${quick.map(([w, t]) => `<button class="btn sm ghost" data-cmd="${w} ${o.piNo}">${t}</button>`).join('')}</div>` : ''}
      ${x.tag ? `<div class="tagline">${esc(x.tag)}</div>` : ''}</div>`;
  }).join('') : `<div class="none">${c ? `Messages from ${esc(c.name)} appear here.<br>Write an order as the customer would.` : ui.chat === 'accounts' ? 'Payment references to verify arrive here.' : 'PIs to cut arrive here.'}</div>`;
  const live = h.mode === 'server' || h.state.settings.send === 'share';
  $('#msg').placeholder = c ? (live ? 'Paste the customer’s message' : `Write as ${c.name.replace(' (demo)', '')}`) : ui.chat === 'accounts' ? 'OK or NO, then the PI number' : 'CUT, then the PI number';
  const waiting = c && orders().some(o => o.customerId === c.id && o.stage === 'pi_sent');
  const ideas = h.mode === 'server' || !c || ui.play ? [] : waiting ? (ui.ideaFor === ui.chat + all.length ? ui.ideas : (ui.ideaFor = ui.chat + all.length, ui.ideas = IDEAS.payment(h))) : IDEAS.customer;
  $('#ideas').innerHTML = ideas.map(t => `<button data-idea="${esc(t)}">${esc(t)}</button>`).join('');
}
async function send(text) { const c = ui.chat; await guard(() => h.receive(c, text)); const o = h.state.messages.findLast(x => x.chat === c && x.dir === 'in')?.orderId; if (o) ui.order = o; render(true); }

/* ---------- staff side ---------- */
const TABS = [['orders', 'Orders'], ['sheet', 'Google Sheet'], ['settings', 'Settings']];
function desk() {
  const n = orders().filter(TODO).length + h.state.people.length + h.state.messages.filter(x => x.status === 'failed').length;
  $('#todo-n').hidden = !n; $('#todo-n').textContent = n;
  $('#tabs').innerHTML = TABS.map(([id, t]) => `<button data-tab="${id}" aria-pressed="${ui.tab === id}">${t}</button>`).join('');
  $('#body').innerHTML = { orders: ordersView, sheet: sheetView, settings: settingsView }[ui.tab]();
}
function alerts() {
  const bad = h.state.messages.filter(x => x.status === 'failed');
  return (h.lab.offline ? '<div class="alert">The Google Sheet is switched off for this test. Orders wait until it answers.</div>' : '')
    + bad.map(x => `<div class="alert bad"><p><b>Message to ${esc(chats().find(c => c.id === x.chat)?.name)} was not delivered.</b> ${esc(x.error)}</p><div><button class="btn sm" data-resend="${x.id}">Send again</button><button class="btn sm ghost" data-share="${x.id}">Share by hand</button></div></div>`).join('')
    + h.state.people.map(p => `<div class="alert"><p><b>Needs a person.</b> ${esc(p.why)}</p><div>${p.orderId ? `<button class="btn sm ghost" data-order="${p.orderId}">Open order</button>` : ''}<button class="btn sm ghost" data-person="${p.id}">Done</button></div></div>`).join('');
}
const pill = o => `<span class="pill s-${o.stage}">${o.stage === 'verified' ? (o.cutting.status === 'done' ? 'Ready to invoice' : 'With cutting') : o.payment.status === 'rejected' && o.stage === 'pi_sent' ? 'Payment not found' : o.payment.status === 'part' && o.stage === 'pi_sent' ? 'Part paid' : STAGES[o.stage]}</span>`;
function ordersView() {
  const all = orders().sort((a, b) => TODO(b) - TODO(a) || b.created - a.created);
  if (!all.length) return alerts() + `<div class="empty"><h2>No orders yet</h2><p>An order appears here as soon as a customer writes one in their group.</p></div>`;
  const o = h.state.orders[ui.order] || all[0]; ui.order = o.id;
  return `${alerts()}<div class="od-split"><ul class="olist">${all.map(x => `<li><button data-order="${x.id}" aria-pressed="${x.id === o.id}">${TODO(x) ? '<i class="now" title="Staff action needed"></i>' : ''}<b>${esc(x.piNo || x.id)}</b><span>${esc(cust(x.customerId).name.replace(' (demo)', ''))}</span>${pill(x)}</button></li>`).join('')}</ul><article class="one">${detail(o)}</article></div>`;
}
const STEPS = o => {
  const past = o.piNo != null, p = o.payment.status, c = o.cutting.status, end = ['cancelled', 'expired'].includes(o.stage);
  const s = [['Order', !['question', 'duplicate'].includes(o.stage)], ['Stock', past || o.stage === 'draft'], ['PI', past], ['Reference', ['checking', 'verified'].includes(p)], ['Accounts', p === 'verified'], ['Cutting', c === 'done'], ['Invoice', !!o.invoiceNo]];
  const at = s.findIndex(x => !x[1]);
  return `<ol class="steps">${s.map(([t, ok], i) => `<li class="${ok ? 'ok' : i === at && !end ? 'at' : ''}${t === 'Cutting' && c === 'hold' ? ' hold' : ''}"><span>${t}</span></li>`).join('')}</ol>`;
};
function detail(o) {
  const c = cust(o.customerId), priced = o.items.length && o.items.every(i => i.rate > 0), T = priced ? h.sum(o) : null, editing = ui.edit === o.id;
  const b = (name, t, k = '') => `<button class="btn sm ${k}" data-act="${name}">${t}</button>`;
  const canCancel = !['invoiced', 'cancelled', 'expired'].includes(o.stage) && o.cutting.status !== 'done';
  const cut = o.cutting.status === 'notified' && ['paid', 'verified'].includes(o.stage) ? b('cut', 'Mark as cut', 'ghost') : '';
  const now = {
    question: () => ['The customer was asked:', `<ul>${o.problems.map(p => `<li>${esc({ unknown: `${p.code} is not in the library`, metres: `${p.code}: metres missing`, unclear: `${p.code}: metres unclear`, unit: `${p.code}: “${p.said}” is not metres`, code: 'No fabric code' }[p.type])}</li>`).join('')}</ul>`, b('edit', 'Fill in for the customer', 'ghost')],
    duplicate: () => [`Same as ${esc(h.state.orders[o.twin]?.piNo || o.twin)}. The customer was asked whether it is a second order. Nothing is reserved.`, '', ''],
    short: () => ['Not enough stock. The customer was offered what is available. Nothing is reserved.', '', b('recheck', 'Check stock again', 'ghost') + b('edit', 'Change metres', 'ghost')],
    sheet: () => [o.retryAt ? `The Google Sheet did not answer. Next automatic check ${clock(o.retryAt)}.` : 'Stock could not be confirmed. See the notice above.', '', b('recheck', 'Check stock again')],
    draft: () => ['Check the draft, then send it. The fabric is already reserved.', '', b('approvePI', 'Approve and send PI', 'accent') + `<button class="btn sm ghost" data-pdf="${o.id}:pi">Preview PDF</button>` + b('edit', 'Change metres', 'ghost')],
    pi_sent: () => [`${o.payment.status === 'rejected' ? 'Accounts could not find the payment. ' : ''}Waiting for ${rs(h.due(o))} from the customer until ${when(o.expires)}.`, `<form class="inline" data-form="reference"><input name="ref" aria-label="Payment reference" placeholder="Reference from a screenshot or call" autocapitalize="characters"><button class="btn sm ghost">Save reference</button></form>`, ''],
    paid: () => [`Reference <b>${esc(o.payment.ref)}</b>. Has the money arrived in the bank?`, `${o.payment.flags?.length ? `<ul class="warn">${o.payment.flags.map(f => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}<form class="inline" data-form="verify"><label>Amount received ₹<input name="amount" inputmode="decimal" value="${h.due(o) / 100}"></label><button class="btn sm accent">Yes, verified</button><button type="button" class="btn sm ghost" data-act="reject">Not found</button></form>`, cut],
    verified: () => { const ch = h.checks(o), ok = ch.every(x => x.ok); return [ok ? 'All checks are met.' : 'The final invoice needs all of these:', `<ul class="checks">${ch.map(x => `<li class="${x.ok ? 'ok' : ''}">${esc(x.text)}</li>`).join('')}</ul>`, (ok ? b('invoice', 'Make final invoice', 'accent') : '') + cut]; },
    invoiced: () => [`Final invoice ${esc(o.invoiceNo)} was sent to the customer.`, '', `<button class="btn sm" data-pdf="${o.id}:invoice">Open invoice</button><button class="btn sm ghost" data-pdf="${o.id}:pi">Open PI</button>`],
    cancelled: () => [`${esc(o.reason)}. The fabric is free again.`, '', ''], expired: () => ['Not paid in time. The fabric is free again.', '', '']
  }[o.stage]();
  return `<header><div><h2>${esc(o.piNo || o.id)}</h2><p>${esc(c.name)}, ${esc(c.city)}</p></div>${T ? `<div class="sum"><b>${rs(T.total)}</b><span>${T.metres} m, incl. GST</span></div>` : ''}</header>
  ${STEPS(o)}
  <div class="next"><p>${now[0]}</p>${now[1]}<div class="btns">${now[2]}${canCancel ? '<button class="linkbtn" data-act="cancel">Cancel order</button>' : ''}</div></div>
  ${o.notes.length && !['invoiced', 'cancelled', 'expired'].includes(o.stage) ? `<div class="notes"><b>Worth a look</b><ul>${o.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}
  ${editing ? editor(o) : `<div class="tw"><table class="t"><thead><tr><th>Fabric</th><th class="r">Metres</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead><tbody>${(T ? T.lines : o.items).map(i => `<tr><td><div class="fab"><img src="${esc(h.fabrics.find(f => f.code === i.code)?.thumb)}" alt="" width="40" height="30" loading="lazy"><span><b class="code">${esc(i.code)}</b> ${esc(i.name)}</span></div></td><td class="r">${i.qty}</td><td class="r">${i.rate ? inr(i.rate * 100, false) : '–'}</td><td class="r">${T ? inr(i.amount) : '–'}</td></tr>`).join('') || '<tr><td colspan="4">No clear lines yet</td></tr>'}</tbody>
  ${T ? `<tfoot>${T.tax.map(t => `<tr><td colspan="3">${t.label}</td><td class="r">${inr(t.amount)}</td></tr>`).join('')}${T.roundOff ? `<tr><td colspan="3">Round off</td><td class="r">${inr(T.roundOff)}</td></tr>` : ''}<tr><td colspan="3">Total</td><td class="r"><b>${inr(T.total)}</b></td></tr></tfoot>` : ''}</table></div>`}
  <details class="hist" ${ui.histOpen === false ? '' : 'open'}><summary>History</summary><ol>${h.state.log.filter(l => l.orderId === o.id).reverse().map(l => `<li><time>${when(l.ts)}</time><div><b>${esc(l.who.replace(' (demo)', ''))}</b> ${esc(l.what)}</div></li>`).join('')}</ol></details>`;
}
function editor(o) {
  const lines = ui.draft[o.id] ||= (o.items.length ? o.items : [{ code: '', qty: '' }]).map(i => ({ code: i.code, qty: i.qty }));
  return `<form class="edit" data-form="edit">${lines.map((l, i) => `<div><select name="code" aria-label="Fabric ${i + 1}"><option value="">Choose a fabric</option>${h.fabrics.map(f => `<option value="${f.code}" ${f.code === l.code ? 'selected' : ''}>${f.code} ${esc(f.name)}</option>`).join('')}</select><input name="qty" inputmode="decimal" value="${esc(l.qty)}" aria-label="Metres ${i + 1}" placeholder="Metres"><button type="button" class="x" data-line="${i}" aria-label="Remove line ${i + 1}">×</button></div>`).join('')}
    <div class="btns"><button type="button" class="linkbtn" data-line="add">Add a line</button><button class="btn sm">Save and check stock</button><button type="button" class="linkbtn" data-do="edit-stop">Back</button></div></form>`;
}
function sheetView() {
  const rows = h.rows, so = h.sheetOrders, name = c => h.fabrics.find(f => f.code === c)?.name || '';
  return `<div class="gs"><h2>Stock</h2><p class="hint">${h.mode === 'demo' ? 'Stands in for the real Google Sheet. Change a stock figure to test it; the next order uses it.' : 'Read from the Google Sheet. Change stock and rates there.'}</p>
  <div class="tw"><table class="t g"><thead><tr><th>Code</th><th>Fabric</th><th class="r">Stock (m)</th><th class="r">Reserved</th><th class="r">Free</th><th class="r">Rate (₹/m)</th></tr></thead><tbody>${rows.map(r => { const free = Math.round((r.stock - r.reserved) * 100) / 100; return `<tr><td class="code">${esc(r.code)}</td><td>${esc(name(r.code))}</td><td class="r">${h.mode === 'demo' ? `<input data-stock="${esc(r.code)}" inputmode="decimal" value="${r.stock}" aria-label="Stock of ${esc(r.code)}">` : r.stock}</td><td class="r">${r.reserved || '–'}</td><td class="r ${free <= 0 ? 'bad' : ''}"><b>${free}</b></td><td class="r">${inr(r.rate * 100, false)}</td></tr>`; }).join('')}</tbody></table></div>
  ${so ? `<h2>Orders</h2><p class="hint">Written by the order desk after every change.</p>${so.length ? `<div class="tw"><table class="t g wide"><thead><tr>${Object.keys(so[0]).map(k => `<th>${esc(k)}</th>`).join('')}</tr></thead><tbody>${so.slice().reverse().map(r => `<tr>${Object.values(r).map(v => `<td>${esc(typeof v === 'number' ? inr(v * 100, false) : v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p class="hint">No rows yet.</p>'}` : ''}</div>`;
}
function settingsView() {
  const s = h.state.settings, sel = (k, opts) => `<select data-set="${k}">${opts.map(([v, t]) => `<option value="${v}" ${String(s[k]) === String(v) ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
  const row = (t, d, c) => `<label class="set"><span><b>${t}</b>${d ? `<small>${d}</small>` : ''}</span>${c}</label>`;
  const link = h.number ? `https://wa.me/${h.number}?text=${encodeURIComponent('Order:\nWLS-__  __ mtr')}` : '';
  return `<div class="sets"><h2>Rules</h2>
  ${row('PI goes to the customer', 'Automatic sending still stops for anything under “Worth a look”.', sel('approvePI', [[true, 'After staff approve it'], [false, 'Automatically']]))}
  ${row('Cutting gets the PI', 'With the reference is faster. After Accounts is safer, because cut fabric cannot go back.', sel('cuttingOn', [['reference', 'With the payment reference'], ['verified', 'After Accounts verify']]))}
  ${row('Final invoice', '', sel('approveInvoice', [[true, 'After staff press the button'], [false, 'Automatically, once all checks are met']]))}
  ${row('Unpaid PI keeps the fabric for', '', sel('holdHours', [[12, '12 hours'], [24, '24 hours'], [48, '48 hours'], [72, '72 hours']]))}
  ${h.mode === 'demo' ? `<h2>WhatsApp</h2>
  ${row('Messages', 'Sharing works with the number and groups you already have: paste a customer message in, then press “Share on WhatsApp” on each reply.', sel('send', [['simulated', 'Simulated'], ['share', 'Share from my own WhatsApp']]))}
  <form class="set" data-form="number"><span><b>Business number</b><small>Country code first, digits only. Saved in this browser and printed on the PI.</small></span><div class="inline"><input name="number" inputmode="tel" value="${esc(h.number)}" placeholder="91XXXXXXXXXX" aria-label="Business number"><button class="btn sm ghost">Save</button></div></form>
  ${link ? `<p class="hint">Order link for customers: <a href="${esc(link)}" target="_blank" rel="noopener">wa.me/${esc(h.number)}</a></p>` : ''}
  <h2>Break something on purpose</h2>
  ${row('Google Sheet', '', `<select data-lab="offline"><option value="">Works</option><option value="1" ${h.lab.offline ? 'selected' : ''}>Does not answer</option></select>`)}
  ${row('WhatsApp messages', '', `<select data-lab="fail"><option value="">All arrive</option>${chats().map(c => `<option value="${c.id}" ${h.lab.fail === c.id ? 'selected' : ''}>${esc(c.name)}: fail</option>`).join('')}</select>`)}
  <div class="set"><span><b>Time</b><small>Now on this desk: ${day(h.now())}, ${clock(h.now())}</small></span><div class="inline"><button class="btn sm ghost" data-skip="15">+15 minutes</button><button class="btn sm ghost" data-skip="1500">+25 hours</button></div></div>
  <p><button class="linkbtn" data-do="reset">Clear all test orders</button></p>` : ''}</div>`;
}

/* ---------- drawing and clicks ---------- */
function render(scroll) {
  if (!h?.state) return;
  const keep = document.activeElement, id = keep?.closest?.('#body') && (keep.name || keep.dataset.stock), val = keep?.value, pos = keep?.selectionStart;
  if (id && ui.lock) return;                                               // never redraw under someone who is typing
  const log = $('#log'), atEnd = scroll || log.scrollHeight - log.scrollTop - log.clientHeight < 60, top = $('#body').scrollTop;
  bar(); chat(); desk();
  if (atEnd) log.scrollTop = log.scrollHeight;
  $('#body').scrollTop = top;
}
const pane = p => { $('.od-grid').dataset.pane = p; document.querySelectorAll('[data-pane]').forEach(b => b.matches('button') && b.setAttribute('aria-pressed', b.dataset.pane === p)); };

document.addEventListener('click', e => {
  const t = e.target.closest('button, a'); if (!t) return; const d = t.dataset, o = h?.state?.orders[ui.order];
  if (d.pane) { pane(d.pane); return; }
  if (d.chat) { ui.chat = d.chat; ui.draftMsg = ''; $('#msg').value = ''; return render(true); }
  if (d.tab) { ui.tab = d.tab; ui.lock = false; render(); $('#body').scrollTop = 0; return; }
  if (d.order) { ui.order = d.order; ui.tab = 'orders'; ui.edit = null; ui.lock = false; render(); if (innerWidth < 1100) $('.one')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (d.play) return guard(() => play(d.play));
  if (d.idea) { $('#msg').value = d.idea; grow(); $('#msg').focus(); return; }
  if (d.cmd) return send(d.cmd);
  if (d.pdf) { const [id, k] = d.pdf.split(':'); return guard(() => openPdf(h.state.orders[id], k)); }
  if (d.share) return guard(() => share(h.state.messages.find(x => x.id === +d.share)));
  if (d.sent) return guard(() => h.markSent(+d.sent));
  if (d.resend) return guard(() => h.resend(+d.resend));
  if (d.person) return guard(() => h.donePerson(+d.person));
  if (d.skip) return guard(() => h.skip(+d.skip * 60e3));
  if (d.line) { readEditor(); const l = ui.draft[o.id]; if (d.line === 'add') l.push({ code: '', qty: '' }); else l.splice(+d.line, 1); ui.lock = false; return render(); }
  if (d.act === 'edit') { ui.edit = o.id; delete ui.draft[o.id]; return render(); }
  if (d.act === 'cancel' && !confirm(`Cancel ${o.piNo || o.id}? The customer is told, and the fabric is free again.`)) return;
  if (d.act) { t.disabled = true; ui.lock = false; return guard(() => h.act(d.act, o.id)).finally(() => render()); }
  if (d.do === 'play-next') return next();
  if (d.do === 'play-stop') { ui.play = null; return render(); }
  if (d.do === 'edit-stop') { ui.edit = null; ui.lock = false; return render(); }
  if (d.do === 'reset' && confirm('Clear all test orders and set the stock back?')) { ui.order = null; ui.seen = {}; return guard(() => h.reset()); }
});
const readEditor = () => { const f = $('.edit'); if (f) ui.draft[ui.order] = [...f.querySelectorAll('div:not(.btns)')].map(r => ({ code: r.querySelector('select').value, qty: r.querySelector('input').value })); };
document.addEventListener('submit', e => {
  const f = e.target; if (f.method === 'dialog') return; e.preventDefault();
  if (f.id === 'box') { const v = $('#msg').value.trim(); if (!v) return; $('#msg').value = ''; grow(); return send(v); }
  const v = Object.fromEntries(new FormData(f)), k = f.dataset.form, id = ui.order; ui.lock = false;
  if (k === 'verify') return guard(() => h.act('verify', id, { amount: Number(v.amount.replace(/,/g, '')) || 0 })).then(() => render());
  if (k === 'reference') return guard(() => h.act('reference', id, { ref: v.ref })).then(() => render());
  if (k === 'edit') { readEditor(); return guard(async () => { await h.act('edit', id, { items: ui.draft[id].filter(l => l.code || l.qty) }); ui.edit = null; }).then(() => render()); }
  if (k === 'number') { const n = v.number.replace(/\D/g, ''); if (n && (n.length < 11 || n.length > 15)) return toast('Write the number with its country code, for example 91 and then 10 digits.'); return guard(() => h.setNumber(n)).then(() => toast(n ? 'Number saved in this browser.' : 'Number removed.')); }
});
document.addEventListener('input', e => { if (e.target.id === 'msg') return grow(); if (e.target.closest('#body') && e.target.matches('input, .edit select')) ui.lock = true; });
document.addEventListener('focusout', e => { if (e.target.closest('#body') && !e.target.closest('form')) ui.lock = false; });
document.addEventListener('change', e => {
  const t = e.target, d = t.dataset;
  if (t.id === 'situation' && t.value) return guard(() => play(t.value));
  if (d.set) return guard(() => h.setting(d.set, { true: true, false: false }[t.value] ?? (isNaN(t.value) ? t.value : Number(t.value))));
  if (d.lab) return guard(() => h.demo({ [d.lab]: d.lab === 'offline' ? !!t.value : t.value }));
  if (d.stock) { const n = Number(t.value); ui.lock = false; if (!(n >= 0) || t.value.trim() === '') { toast('Stock must be a number of metres.'); return render(); } return guard(() => h.stock(d.stock, Math.round(n * 100) / 100)); }
});
document.addEventListener('toggle', e => { if (e.target.classList?.contains('hist')) ui.histOpen = e.target.open; }, true);
const grow = () => { const m = $('#msg'); m.style.height = 'auto'; m.style.height = Math.min(m.scrollHeight + 2, 130) + 'px'; };
$('#msg').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); $('#box').requestSubmit(); } });

function login() {
  const d = $('#login'); if (d.open) return; d.showModal();
  d.querySelector('form').onsubmit = async e => { e.preventDefault(); const v = Object.fromEntries(new FormData(e.target)); try { await h.login(v.name, v.password); d.close(); render(true); } catch (x) { d.querySelector('.err').textContent = x.login ? 'Wrong password.' : x.message; } };
  d.oncancel = e => e.preventDefault();
}
openHost(e => { if (e instanceof Error) toast(e.message); render(); }).then(x => {
  h = x; h.poll?.();
  if (h.needsLogin) return login();
  render(true);
}).catch(e => { $('#bar').innerHTML = `<p class="bad">${esc(e.message)} ${location.protocol === 'file:' ? 'Open the site with start-windows.bat or start-mac.command, not by double-clicking this file.' : ''}</p>`; });
