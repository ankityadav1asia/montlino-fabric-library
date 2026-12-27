/* The order desk: every rule of the workflow, in one place.
 *
 * The same file runs in the browser (demo) and on the server (live). It knows nothing about WhatsApp
 * or Google: it is given three helpers and keeps its whole memory in one plain object, `state`.
 *   sheet      reserve / release / consume / list / saveOrder   (stock: always checked in the Google Sheet)
 *   transport  send(message)                                    (WhatsApp, or the simulator)
 *   save       save(state)                                      (after every change)
 *   checkpoint the same, before and after each single message   (server only: a crash must not send anything twice)
 */
import { parse } from './parse.mjs';
import { totals, inr, finYear } from './money.mjs';

export const SETTINGS = {
  approvePI: true,            // staff approve every PI before it goes out
  approveInvoice: true,       // staff press the button for the final invoice
  cuttingOn: 'reference',     // 'reference' = with the payment reference, 'verified' = after Accounts confirm
  holdHours: 24,              // how long an unpaid PI keeps the cloth reserved
  duplicateHours: 24,         // same customer + same fabrics and metres inside this time = ask first
  largeMetres: 60,            // more than this on one line is pointed out to staff
  send: 'simulated'           // 'simulated' | 'share' (from your own WhatsApp) | 'api'
};
export const STAGES = {
  question: 'Waiting for customer', duplicate: 'Possible duplicate', short: 'Not enough stock', sheet: 'Stock not checked yet',
  draft: 'PI to approve', pi_sent: 'Waiting for payment', paid: 'Accounts to verify', verified: 'Payment verified',
  invoiced: 'Invoiced', cancelled: 'Cancelled', expired: 'Expired'
};
const CLOSED = ['invoiced', 'cancelled', 'expired'];
const MIN = 60e3, HOUR = 3600e3;
const RETRY = [30e3, 2 * MIN, 10 * MIN];              // three automatic tries after the first one
const m = q => `${q}\u00a0m`;
const list = items => items.map(i => `${i.code} ${i.name}: ${m(i.qty)}`).join('\n');

export const emptyState = () => ({ v: 1, seq: { order: 0, msg: 0, pi: {}, inv: {} }, settings: { ...SETTINGS }, orders: {}, messages: [], seen: {}, refs: {}, pending: {}, people: [], log: [] });

export class OrderDesk {
  constructor({ company, customers, fabrics, sheet, transport, state, save = () => {}, checkpoint = () => {}, now = () => Date.now() }) {
    Object.assign(this, { company, customers, fabrics, sheet, transport, save, checkpoint, now });
    this.state = state || emptyState();
    this.state.settings = { ...SETTINGS, ...this.state.settings };
    this.state.messages.filter(x => x.status === 'sending').forEach(x => { x.status = 'unconfirmed'; x.next = this.now(); });   // stopped in the middle of sending
    this.queue = Promise.resolve();
    this.sheetRest = 0;                                // after a failure the sheet is left alone for 30 seconds
  }

  /* One thing at a time: two messages in the same second can never reserve the same cloth. */
  run(fn) {
    const job = this.queue.then(async () => {
      try { return await fn(); }
      finally { await this.flush(); await this.syncSheet(); await this.save(this.state); }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  customer(id) { return this.customers.find(c => c.id === id); }
  order(id) { const o = this.state.orders[id]; if (!o) throw new Error('This order does not exist.'); return o; }
  log(orderId, who, what) { this.state.log.push({ ts: this.now(), orderId, who, what }); if (this.state.log.length > 4000) this.state.log.splice(0, 500); }
  person(orderId, chat, why) { this.state.people.push({ id: ++this.state.seq.msg, ts: this.now(), orderId, chat, why }); this.log(orderId, 'Order desk', `Needs a person: ${why}`); }
  touch(o, stage) { if (stage) o.stage = stage; o.updated = this.now(); o.dirty = true; }
  sum(o) { return totals(o.items, { gstPercent: this.company.gst_percent, sameState: this.customer(o.customerId).state_code === this.company.state_code }); }
  due(o) { return Math.max(0, this.sum(o).total - o.payment.received); }

  /* ================= messages coming in ================= */
  receive(msg) { return this.run(() => this._receive(msg)); }
  async _receive({ chat, from, role = 'customer', text = '', wamid, media }) {
    const s = this.state;
    if (wamid) {                                       // WhatsApp delivers some messages twice
      if (s.seen[wamid]) { this.log(null, 'Order desk', 'Same WhatsApp message delivered twice; the second copy was ignored.'); return { ignored: true }; }
      s.seen[wamid] = this.now();
      const ids = Object.keys(s.seen); if (ids.length > 5000) ids.slice(0, 1000).forEach(k => delete s.seen[k]);
    }
    const entry = { id: ++s.seq.msg, ts: this.now(), chat, dir: 'in', from, role, text: String(text).slice(0, 4000), media };
    s.messages.push(entry);
    if (chat === 'accounts') return this.fromAccounts(entry);
    if (chat === 'cutting') return this.fromCutting(entry);
    const c = this.customer(chat);
    if (!c) { entry.tag = 'Unknown sender'; return this.person(null, chat, `Message from a number that is not in the customer list (${from}): “${entry.text.slice(0, 160)}”`); }
    if (role === 'staff') { entry.tag = 'Staff message, not read as an order'; return; }
    return this.fromCustomer(c, entry);
  }

  async fromCustomer(c, entry) {
    const p = parse(entry.text, this.fabrics), chat = c.id;
    if (entry.media && !p.ref) {
      entry.tag = 'Picture';
      if (this.awaiting(chat).length) { this.say(chat, 'Thank you. Please also type the UTR / reference number from the payment, so that Accounts can match it.'); }
      return this.person(null, chat, `${c.name} sent a picture. The order desk does not read pictures.`);
    }
    const waiting = Object.values(this.state.orders).filter(o => o.customerId === c.id && ['question', 'duplicate', 'short'].includes(o.stage)).pop();
    if (waiting && p.kind !== 'payment' && p.kind !== 'enquiry') { entry.orderId = waiting.id; if (await this.answer(waiting, p, entry)) return; entry.orderId = undefined; }

    const asked = this.state.pending[chat];
    if (asked?.enquiry && p.yes) { delete this.state.pending[chat]; return this.newOrder(c, { items: asked.enquiry, problems: [], notes: [] }, entry); }
    if (asked?.payment && p.pi && !p.ref) { delete this.state.pending[chat]; return this.payment(c, { ...asked.payment, pi: p.pi }, entry); }

    if (p.kind === 'payment') return this.payment(c, p, entry);
    if (p.kind === 'cancel') return this.customerCancels(c, p, entry);
    if (p.kind === 'enquiry') return this.enquiry(c, p, entry);
    if (p.kind === 'order') return this.newOrder(c, p, entry);
    entry.tag = 'Not an order, left alone';
  }

  async enquiry(c, p, entry) {
    entry.tag = 'Stock question';
    if (p.asksRate) this.person(null, c.id, `${c.name} asked about a rate or discount.`);
    if (!p.asked.length) return this.say(c.id, 'That code is not in our library. Please check the code on the swatch label.');
    let rows;
    try { rows = await this.sheet.list(); }
    catch { return this.person(null, c.id, `${c.name} asked about stock, but the Google Sheet did not answer.`); }
    const text = p.asked.map(code => {
      const r = rows.find(x => x.code === code), free = r ? r.stock - r.reserved : 0, want = p.items.find(i => i.code === code)?.qty;
      return `${code} ${this.fabrics.find(f => f.code === code).name}: ${want ? (free >= want ? `${m(want)} available` : free > 0 ? `only ${m(round(free))} available` : 'out of stock') : free > 0 ? 'in stock' : 'out of stock'}`;
    }).join('\n');
    const ready = p.items.length && !p.problems.length;
    if (ready) this.state.pending[c.id] = { enquiry: p.items };
    this.say(c.id, `${text}\n\n${ready ? 'Reply YES to place this order.' : 'To order, send the code and metres, for example: ' + p.asked[0] + ' 5 mtr'}`);
  }

  /* ================= order ================= */
  async newOrder(c, p, entry) {
    const s = this.state, id = `ORD-${String(++s.seq.order).padStart(4, '0')}`, t = this.now();
    delete s.pending[c.id];
    const o = s.orders[id] = {
      id, customerId: c.id, stage: 'question', items: p.items.map(i => this.line(i)), problems: p.problems, notes: [...p.notes], text: entry.text,
      piNo: null, piDate: null, expires: null, invoiceNo: null, invoiceDate: null, asked: 0,
      payment: { status: 'none', received: 0, tries: [] }, cutting: { status: 'none' }, stockTaken: false, created: t, updated: t, dirty: true
    };
    entry.orderId = id;
    this.log(id, c.name, `Order received on WhatsApp: ${p.items.length ? o.items.map(i => `${i.code} ${m(i.qty)}`).join(', ') : 'no clear line yet'}${p.problems.length ? `. To clarify: ${p.problems.map(x => x.code || 'fabric code').join(', ')}` : ''}.`);
    if (p.problems.length) return this.ask(o);
    return this.beforeStock(o);
  }
  line(i) { return { code: i.code, name: this.fabrics.find(f => f.code === i.code).name, qty: i.qty, rate: 0 }; }

  ask(o) {
    if (++o.asked > 2) { this.touch(o, 'question'); this.say(o.customerId, 'Thank you. A colleague will check this order with you here.', { orderId: o.id }); return this.person(o.id, o.customerId, 'The message is still unclear after two questions.'); }
    const q = o.problems.map(p => ({
      unknown: `• ${p.code} is not in our library. Which code did you mean?`,
      metres: `• ${p.code}: how many metres?`,
      unclear: `• ${p.code}: the metres are not clear. Please write one number, for example ${p.code} 5 mtr`,
      unit: `• ${p.code}: you wrote “${p.said}”. How many metres is that?`,
      code: `• Please send the fabric code from the label.${p.suggest?.length ? ' Is it one of these?\n   ' + p.suggest.join('\n   ') : ''}`
    })[p.type]).join('\n');
    this.touch(o, 'question');
    this.say(o.customerId, `Thank you for the order. One thing to check:\n${q}${o.items.length ? `\n\nClear so far:\n${list(o.items)}` : ''}\n\nReply here, or SKIP to leave ${o.problems.length > 1 ? 'these lines' : 'this line'} out.`, { orderId: o.id });
  }

  /* A reply while the order waits for the customer. Returns false if the message was not an answer. */
  async answer(o, p, entry) {
    if (p.kind === 'cancel' || (p.no && o.stage !== 'question')) {
      await this._cancel(o, this.customer(o.customerId).name, o.stage === 'duplicate' ? 'Duplicate, confirmed by the customer' : 'Cancelled by the customer');
      return true;
    }
    if (o.stage === 'duplicate') {
      if (p.yes) { o.dupOk = true; this.log(o.id, 'Customer', 'Confirmed: this is a second, separate order.'); await this.checkStock(o); return true; }
      return false;
    }
    if (o.stage === 'short') {
      if (p.yes) {
        o.items = o.items.map(i => ({ ...i, qty: Math.min(i.qty, i.free) })).filter(i => i.qty > 0);
        o.notes.push('Reduced to the available metres, agreed by the customer.');
        if (!o.items.length) { await this._cancel(o, 'Order desk', 'Nothing in stock'); return true; }
        await this.checkStock(o); return true;
      }
      if (p.kind === 'order' && p.items.length && !p.problems.length) { o.items = p.items.map(i => this.line(i)); o.notes.push('Changed by the customer after the stock check.'); await this.checkStock(o); return true; }
      return false;
    }
    if (p.skip) o.problems = [];
    else if (p.items.length || p.problems.length) {
      for (const i of p.items) {
        const same = o.problems.findIndex(x => x.code === i.code), at = same >= 0 ? same : o.problems.findIndex(x => ['unknown', 'code'].includes(x.type));
        if (at >= 0) o.problems.splice(at, 1);
        const have = o.items.find(x => x.code === i.code);
        if (have) have.qty = i.qty; else o.items.push(this.line(i));
      }
      for (const n of p.problems) {
        const at = o.problems.findIndex(x => x.code === n.code || ['unknown', 'code'].includes(x.type));
        if (n.type === 'metres' && at >= 0 && o.problems[at].qty) { o.items.push(this.line({ code: n.code, qty: o.problems[at].qty })); o.problems.splice(at, 1); }   // "I meant WLS-10": the metres were already given
        else if (at >= 0) o.problems[at] = n; else o.problems.push(n);
      }
    } else if (p.bareQty && o.problems.length === 1 && ['metres', 'unclear', 'unit'].includes(o.problems[0].type)) o.items.push(this.line({ code: o.problems.pop().code, qty: p.bareQty }));
    else return false;
    o.notes.push(...p.notes);
    this.log(o.id, 'Customer', 'Answered the question.');
    if (o.problems.length) this.ask(o);
    else if (!o.items.length) await this._cancel(o, 'Order desk', 'No lines left');
    else await this.beforeStock(o);
    return true;
  }

  async beforeStock(o) {
    const key = x => x.items.map(i => `${i.code}:${i.qty}`).sort().join('|');
    const twin = Object.values(this.state.orders).find(x => x.id !== o.id && x.customerId === o.customerId && !['cancelled', 'expired', 'question'].includes(x.stage)
      && o.created - x.created < this.state.settings.duplicateHours * HOUR && key(x) === key(o));
    if (twin && !o.dupOk) {
      o.twin = twin.id; this.touch(o, 'duplicate');
      this.log(o.id, 'Order desk', `Same fabrics and metres as ${twin.piNo || twin.id}. Asked the customer before doing anything.`);
      return this.say(o.customerId, `We already have the same order from you${twin.piNo ? ` (${twin.piNo})` : ''}:\n${list(o.items)}\n\nReply YES if this is a second, separate order, or NO if it was sent twice.`, { orderId: o.id });
    }
    return this.checkStock(o);
  }

  /* Checks and reserves in one step. All lines are reserved, or none. */
  async checkStock(o) {
    let r;
    try { r = await this.sheet.reserve(o.id, o.items.map(({ code, qty }) => ({ code, qty }))); }
    catch (e) {
      if (o.stage !== 'sheet') this.say(o.customerId, 'Order received. We are checking stock and will send the PI shortly.', { orderId: o.id, key: `${o.id}:wait` });
      o.sheetTries = (o.sheetTries || 0) + 1; o.retryAt = this.now() + RETRY[Math.min(o.sheetTries, RETRY.length) - 1];
      this.touch(o, 'sheet');
      return this.log(o.id, 'Order desk', `Stock could not be checked: ${e.message} Nothing was promised. Trying again automatically.`);
    }
    o.sheetTries = 0; o.retryAt = null; this.sheetRest = 0;
    o.items = o.items.map(i => { const l = r.lines.find(x => x.code === i.code) || { free: 0, rate: 0 }; return { ...i, free: round(l.free), rate: Number(l.rate) || 0 }; });
    if (!r.ok) {
      this.touch(o, 'short');
      this.log(o.id, 'Google Sheet', 'Not enough stock: ' + o.items.filter(i => i.free < i.qty).map(i => `${i.code} asked ${m(i.qty)}, free ${m(Math.max(0, i.free))}`).join('; '));
      const some = o.items.some(i => i.free > 0);
      return this.say(o.customerId, `Stock check:\n${o.items.map(i => `${i.free >= i.qty ? '✓' : '✗'} ${i.code} ${i.name}: ${i.free >= i.qty ? `${m(i.qty)} available` : i.free > 0 ? `only ${m(i.free)} of ${m(i.qty)} available` : 'out of stock'}`).join('\n')}\n\n${some ? 'Reply 1 to take what is available, 2 to cancel, or send a changed order.' : 'Reply 2 to cancel, or send a different fabric code.'}`, { orderId: o.id });
    }
    const noRate = o.items.filter(i => !(i.rate > 0));
    if (noRate.length) {
      await this.freeStock(o); this.touch(o, 'sheet'); o.retryAt = null;
      return this.person(o.id, o.customerId, `No rate in the Google Sheet for ${noRate.map(i => i.code).join(', ')}. Add it, then press “Check stock again”.`);
    }
    const big = o.items.filter(i => i.qty > this.state.settings.largeMetres);
    if (big.length) o.notes.push(`Unusually large quantity: ${big.map(i => `${i.code} ${m(i.qty)}`).join(', ')}.`);
    const others = Object.values(this.state.orders).filter(x => x.id !== o.id && x.customerId === o.customerId && x.stage === 'pi_sent');
    if (others.length) o.notes.push(`This customer also has an unpaid PI: ${others.map(x => x.piNo).join(', ')}.`);
    o.notes = [...new Set(o.notes)];
    this.touch(o, 'draft');
    this.log(o.id, 'Google Sheet', `Stock is available and reserved: ${o.items.map(i => `${i.code} ${m(i.qty)}`).join(', ')}.`);
    this.log(o.id, 'Order desk', 'Draft PI prepared.');
    if (!this.state.settings.approvePI && !o.notes.length) return this._approvePI(o, 'Automatic rule');
  }

  /* ================= what staff can do ================= */
  act(name, orderId, by = 'Staff', args = {}) {
    return this.run(async () => {
      const o = this.order(orderId);
      const allowed = {
        approvePI: ['draft'], edit: ['draft', 'short', 'question', 'sheet'], recheck: ['sheet', 'short'],
        verify: ['paid'], reject: ['paid'], reference: ['pi_sent'], cut: null, invoice: null, cancel: null
      };
      if (!(name in allowed)) throw new Error('Unknown action.');
      if (allowed[name] && !allowed[name].includes(o.stage)) throw new Error(`Not possible now: ${o.piNo || o.id} is “${STAGES[o.stage]}”.`);
      return { approvePI: () => this._approvePI(o, by), edit: () => this._edit(o, by, args.items), recheck: () => this.checkStock(o),
        verify: () => this._verify(o, by, args.amount), reject: () => this._reject(o, by), cut: () => this._cut(o, by), reference: () => this._reference(o, by, args),
        invoice: () => this._invoice(o, by), cancel: () => this._cancel(o, by, args.reason || 'Cancelled by staff') }[name]();
    });
  }
  setting(key, value) { return this.run(async () => { if (!(key in SETTINGS)) throw new Error('Unknown setting.'); this.state.settings[key] = value; }); }
  donePerson(id) { return this.run(async () => { this.state.people = this.state.people.filter(p => p.id !== id); }); }

  async _edit(o, by, items) {
    const clean = (items || []).map(i => ({ code: String(i.code), qty: round(Number(i.qty)) })).filter(i => i.qty > 0);
    if (!clean.length) throw new Error('Keep at least one line with metres.');
    if (clean.some(i => !this.fabrics.some(f => f.code === i.code))) throw new Error('One of the codes is not in the library.');
    if (new Set(clean.map(i => i.code)).size !== clean.length) throw new Error('The same code is on two lines.');
    const rows = await this.sheet.list(), mine = code => ['draft'].includes(o.stage) ? o.items.find(i => i.code === code)?.qty || 0 : 0;
    for (const i of clean) { const x = rows.find(y => y.code === i.code), free = x ? round(x.stock - x.reserved + mine(i.code)) : 0; if (i.qty > free) throw new Error(`${i.code}: only ${m(Math.max(0, free))} free in the Google Sheet.`); }
    o.items = clean.map(i => this.line(i)); o.problems = [];
    this.log(o.id, by, `Changed the order to ${o.items.map(i => `${i.code} ${m(i.qty)}`).join(', ')}.`);
    await this.checkStock(o);
  }

  async _approvePI(o, by) {
    const t = this.now(), fy = finYear(t), s = this.state;
    s.seq.pi[fy] = (s.seq.pi[fy] || 0) + 1;            // the number is given on approval, so there are no gaps
    o.piNo = `PI/${fy}/${String(s.seq.pi[fy]).padStart(4, '0')}`; o.piDate = t; o.expires = o.payBy = t + s.settings.holdHours * HOUR;
    this.touch(o, 'pi_sent');
    this.log(o.id, by, `Approved ${o.piNo}.`);
    const c = this.company;
    this.say(o.customerId, `Proforma Invoice ${o.piNo}\n${list(o.items)}\nTotal: ₹${inr(this.sum(o).total, false)} incl. GST\n\nPay to: ${c.bank.name}, A/c ${c.bank.account}, IFSC ${c.bank.ifsc}\nThen send the UTR / reference number here. Fabric is reserved for ${s.settings.holdHours} hours.`, { orderId: o.id, key: `${o.id}:pi`, doc: 'pi' });
  }

  /* ================= payment ================= */
  awaiting(chat) { return Object.values(this.state.orders).filter(o => o.customerId === chat && o.stage === 'pi_sent'); }

  async payment(c, p, entry) {
    const chat = c.id, s = this.state;
    entry.tag = 'Payment';
    if (p.ref && s.refs[p.ref]) {
      const x = s.orders[s.refs[p.ref]];
      if ((!p.pi || p.pi === x.piNo) && x.customerId === chat && x.payment.ref === p.ref && ['paid', 'verified', 'invoiced'].includes(x.stage)) {
        entry.orderId = x.id; this.log(x.id, 'Order desk', 'Same payment reference sent again; nobody was notified twice.');
        return this.say(chat, `We already have this reference for ${x.piNo}. No need to send it again.${this.awaiting(chat).length ? ` For another PI, please send that payment’s reference with its PI number.` : ''}`, { orderId: x.id });
      }
    }
    const open = this.awaiting(chat);
    if (!open.length) { this.say(chat, 'Thank you. We do not see an unpaid PI for you; a colleague will check.'); return this.person(null, chat, `${c.name} sent a payment message, but has no unpaid PI.`); }
    let o = p.pi ? open.find(x => x.piNo === p.pi) : open.length === 1 ? open[0] : null;
    if (!o && !p.pi && p.amount) { const same = open.filter(x => this.due(x) === Math.round(p.amount * 100)); if (same.length === 1) o = same[0]; }
    if (!p.ref) return this.say(chat, 'Thank you. Please send the UTR / transaction reference number so that Accounts can match the payment.', { orderId: o?.id });
    if (!o) { s.pending[chat] = { payment: { ref: p.ref, amount: p.amount } }; return this.say(chat, `Which PI is this payment for?\n${open.map(x => `${x.piNo}: ₹${inr(this.due(x), false)}`).join('\n')}`); }

    entry.orderId = o.id;
    const flags = [], used = s.refs[p.ref], due = this.due(o);
    if (used && used !== o.id) flags.push(`This reference was already used for ${s.orders[used].piNo}.`);
    if (used === o.id && o.payment.tries.some(x => x.ref === p.ref)) flags.push('Accounts could not find this reference before.');
    if (p.amount && Math.round(p.amount * 100) !== due) flags.push(`Customer wrote ₹${inr(Math.round(p.amount * 100), false)}, the amount due is ₹${inr(due, false)}.`);
    if (!used) s.refs[p.ref] = o.id;
    Object.assign(o.payment, { status: 'checking', ref: p.ref, said: p.amount || null, flags, at: this.now() });
    this.touch(o, 'paid');
    this.log(o.id, c.name, `Payment reference received: ${p.ref}.`);
    const n = o.payment.tries.length + 1;
    this.say('accounts', `PAYMENT TO VERIFY\nCustomer: ${c.name}, ${c.city}\nPI: ${o.piNo}\nAmount due: ₹${inr(due, false)}\nReference: ${p.ref}${flags.length ? `\n\n⚠ ${flags.join('\n⚠ ')}` : ''}\n\nReply OK ${o.piNo} or NO ${o.piNo}`, { orderId: o.id, key: `${o.id}:accounts:${n}`, doc: 'pi' });
    if (s.settings.cuttingOn === 'reference') {
      if (o.cutting.status === 'none' && !flags.length) this.toCutting(o);
      else if (o.cutting.status === 'none') this.log(o.id, 'Order desk', 'Cutting was not notified, because the payment reference looks wrong. It goes out once Accounts verify.');
    }
    this.say(chat, `Reference ${p.ref} received for ${o.piNo}. Accounts will confirm shortly.`, { orderId: o.id });
  }

  /* the customer sent a screenshot or phoned: staff type the reference in */
  async _reference(o, by, { ref, amount }) {
    ref = String(ref || '').toUpperCase().replace(/\s/g, '');
    if (!/^[A-Z0-9]{8,22}$/.test(ref)) throw new Error('A reference has 8 to 22 letters and digits.');
    this.log(o.id, by, 'Typed in the payment reference.');
    return this.payment(this.customer(o.customerId), { ref, amount: Number(amount) || null, pi: o.piNo }, {});
  }

  toCutting(o) {
    const ok = o.payment.status === 'verified', c = this.customer(o.customerId);
    o.cutting = { status: 'notified', at: this.now() };
    this.say('cutting', `CUTTING ORDER ${o.piNo}\nCustomer: ${c.name}, ${c.city}\n${list(o.items)}\nTotal: ${m(this.sum(o).metres)}\n\nPayment: ${ok ? 'verified by Accounts' : 'reference received, Accounts are still checking'}\nReply CUT ${o.piNo} when finished`, { orderId: o.id, key: `${o.id}:cutting`, doc: 'pi' });
    this.log(o.id, 'Order desk', 'PI posted to the Cutting group.');
  }

  /* "OK PI/26-27/0004", "ok 4", "NO PI/26-27/0004": typed in the group, or by the buttons under the message.
   * The number is required: a plain "ok" between colleagues must never count as "the money arrived". */
  find(text, stages) {
    const full = parse(text, this.fabrics).pi, short = String(text).match(/\b0*(\d{1,4})\b/);
    const all = Object.values(this.state.orders).filter(o => o.piNo && !CLOSED.includes(o.stage) && stages(o));
    return full ? all.find(o => o.piNo === full) : short ? all.find(o => Number(o.piNo.split('/')[2]) === Number(short[1])) : null;
  }
  async fromAccounts(entry) {
    const t = entry.text.trim(), yes = /^(ok|okay|yes|verified|received|done|confirm)/i.test(t), no = /^(no\b|not |nahi|reject)/i.test(t);
    if ((!yes && !no) || !/\d/.test(t)) { entry.tag = 'No PI number, left alone'; return; }
    const o = this.find(t, x => x.stage === 'paid');
    if (!o) return this.say('accounts', 'No payment is waiting under that PI number. Please write it as OK PI/26-27/0001.');
    entry.orderId = o.id;
    const paid = t.match(/(?:₹|rs\.?|amount|received)\s*:?\s*([\d,]+(?:\.\d+)?)/i);
    return yes ? this._verify(o, entry.from, paid ? Number(paid[1].replace(/,/g, '')) : undefined) : this._reject(o, entry.from);
  }
  async fromCutting(entry) {
    if (!/^(cut|done|finished|kat)/i.test(entry.text.trim()) || !/\d/.test(entry.text)) { entry.tag = 'No PI number, left alone'; return; }
    const o = this.find(entry.text, x => ['notified', 'hold'].includes(x.cutting.status));
    if (!o) return this.say('cutting', 'No open cutting order under that PI number. Please write it as CUT PI/26-27/0001.');
    entry.orderId = o.id;
    if (o.cutting.status === 'hold') return this.say('cutting', `${o.piNo} is ON HOLD. Please wait for the message that lifts the hold.`, { orderId: o.id });
    return this._cut(o, entry.from);
  }

  async _verify(o, by, amount) {
    const due = this.due(o), said = o.payment.said ? Math.round(o.payment.said * 100) : null;
    if (amount === undefined && said !== null && said !== due) {
      return this.say('accounts', `${o.piNo}: the customer wrote ₹${inr(said, false)}, but ₹${inr(due, false)} is due. How much arrived? Reply: OK ${o.piNo} Rs ${said / 100}`, { orderId: o.id });
    }
    const got = amount === undefined ? due : Math.round(amount * 100);
    if (!(got > 0)) throw new Error('Enter the amount that arrived.');
    o.payment.received += got;
    o.payment.tries.push({ ref: o.payment.ref, amount: got, ok: true, by, at: this.now() });
    this.state.refs[o.payment.ref] = this.state.refs[o.payment.ref] || o.id;
    const left = this.due(o);
    if (left > 0) {
      o.payment.status = 'part'; o.expires = this.now() + this.state.settings.holdHours * HOUR; this.touch(o, 'pi_sent');
      this.log(o.id, by, `₹${inr(got, false)} verified, ₹${inr(left, false)} still due.`);
      return this.say(o.customerId, `₹${inr(got, false)} received for ${o.piNo}. Balance due: ₹${inr(left, false)}. Please send the reference number after paying it.`, { orderId: o.id });
    }
    if (got > due) this.person(o.id, o.customerId, `₹${inr(got - due, false)} more than due arrived for ${o.piNo}. Please settle it with the customer.`);
    o.payment.status = 'verified'; this.touch(o, 'verified');
    this.log(o.id, by, `Payment verified: ₹${inr(got, false)}, reference ${o.payment.ref}.`);
    this.say(o.customerId, `Payment confirmed for ${o.piNo}. Thank you.${o.cutting.status === 'done' ? '' : ' Your fabric is with our cutting team.'}`, { orderId: o.id, key: `${o.id}:confirmed` });
    if (o.cutting.status === 'none') this.toCutting(o);
    else if (o.cutting.status === 'hold') { o.cutting.status = 'notified'; this.say('cutting', `HOLD LIFTED ${o.piNo}\nPayment is verified. Please continue cutting.`, { orderId: o.id }); }
    await this.maybeInvoice(o);
  }

  async _reject(o, by) {
    o.payment.tries.push({ ref: o.payment.ref, ok: false, by, at: this.now() });
    o.payment.status = 'rejected'; o.expires = this.now() + this.state.settings.holdHours * HOUR; this.touch(o, 'pi_sent');
    this.log(o.id, by, `Payment not found under reference ${o.payment.ref}.`);
    this.say(o.customerId, `Accounts could not find the payment for ${o.piNo} under reference ${o.payment.ref}. Please check the number and send it again.`, { orderId: o.id });
    if (o.cutting.status === 'notified') { o.cutting.status = 'hold'; this.say('cutting', `HOLD ${o.piNo}\nThe payment was not found. Please stop cutting this order until further notice.`, { orderId: o.id }); }
    else if (o.cutting.status === 'done') this.person(o.id, 'cutting', `${o.piNo} is already cut, but the payment was not found.`);
  }

  /* ================= cutting, invoice ================= */
  async _cut(o, by) {
    if (o.cutting.status !== 'notified') throw new Error(o.cutting.status === 'hold' ? 'This order is on hold.' : 'Cutting has not received this order, or has already finished it.');
    o.cutting = { ...o.cutting, status: 'done', doneAt: this.now(), by }; this.touch(o);
    this.log(o.id, by, 'Cutting finished.');
    await this.takeStock(o);
    await this.maybeInvoice(o);
  }
  async takeStock(o) {
    try { await this.sheet.consume(o.id); o.stockTaken = true; o.stockTodo = null; this.log(o.id, 'Google Sheet', 'Cut metres taken out of stock.'); }
    catch (e) { this.sheetRest = this.now() + RETRY[0]; if (o.stockTodo !== 'consume') this.log(o.id, 'Order desk', `Stock could not be updated: ${e.message} Trying again automatically.`); o.stockTodo = 'consume'; }
    this.touch(o);
  }
  async freeStock(o) {
    try { await this.sheet.release(o.id); o.stockTodo = null; }
    catch (e) { this.sheetRest = this.now() + RETRY[0]; if (o.stockTodo !== 'release') this.log(o.id, 'Order desk', `The reservation could not be released: ${e.message} Trying again automatically.`); o.stockTodo = 'release'; }
  }

  checks(o) {
    const c = this.customer(o.customerId);
    return [
      { ok: o.payment.status === 'verified', text: 'Payment verified in full by Accounts' },
      { ok: o.cutting.status === 'done', text: 'Cutting finished' },
      { ok: o.stockTaken, text: 'Cut metres taken out of stock in the Google Sheet' },
      { ok: Boolean(c.gstin && c.address && c.state_code), text: 'Customer GSTIN, address and state on file' }
    ];
  }
  async maybeInvoice(o) { if (!this.state.settings.approveInvoice && this.checks(o).every(x => x.ok)) await this._invoice(o, 'Automatic rule'); }
  async _invoice(o, by) {
    if (o.invoiceNo) throw new Error(`Invoice ${o.invoiceNo} has already been made.`);
    const missing = this.checks(o).filter(x => !x.ok);
    if (missing.length || o.stage !== 'verified') throw new Error('Not ready: ' + missing.map(x => x.text.toLowerCase()).join(', ') + '.');
    const t = this.now(), fy = finYear(t), s = this.state;
    s.seq.inv[fy] = (s.seq.inv[fy] || 0) + 1;
    o.invoiceNo = `${this.company.invoice_prefix}/${fy}/${String(s.seq.inv[fy]).padStart(4, '0')}`; o.invoiceDate = t;
    this.touch(o, 'invoiced');
    this.log(o.id, by, `Final invoice ${o.invoiceNo} made from ${o.piNo}.`);
    this.say(o.customerId, `Your order is ready. Invoice ${o.invoiceNo} for ${o.piNo} is attached. Thank you.`, { orderId: o.id, key: `${o.id}:invoice`, doc: 'invoice' });
  }

  /* ================= cancel, expiry ================= */
  async customerCancels(c, p, entry) {
    const live = Object.values(this.state.orders).filter(o => o.customerId === c.id && !CLOSED.includes(o.stage));
    const o = p.pi ? live.find(x => x.piNo === p.pi) : live.length === 1 && !p.mixed ? live[0] : null;
    if (!o) { this.say(c.id, live.length ? `Which order should we cancel?\n${live.map(x => `${x.piNo || x.id}: ${x.items.map(i => i.code).join(', ')}`).join('\n')}\nA colleague will confirm here.` : 'There is no open order to cancel.'); if (live.length) this.person(null, c.id, `${c.name} wants to cancel, but it is not clear which order.`); return; }
    entry.orderId = o.id;
    if (o.payment.status !== 'none' || o.cutting.status !== 'none') { this.say(c.id, `${o.piNo} is already in progress. A colleague will reply here about cancelling it.`, { orderId: o.id }); return this.person(o.id, c.id, `${c.name} wants to cancel ${o.piNo} after paying.`); }
    return this._cancel(o, c.name, 'Cancelled by the customer');
  }
  async _cancel(o, by, reason) {
    if (CLOSED.includes(o.stage)) throw new Error('This order is already closed.');
    if (o.cutting.status === 'done') throw new Error('The fabric is already cut. Settle this one with the customer directly.');
    const told = o.cutting.status !== 'none';
    o.reason = reason; this.touch(o, 'cancelled'); this.log(o.id, by, reason + '.');
    await this.freeStock(o);
    if (told) { o.cutting.status = 'stopped'; this.say('cutting', `CANCELLED ${o.piNo}\nPlease do not cut this order.`, { orderId: o.id, key: `${o.id}:cancel` }); }
    if (o.payment.received > 0) this.person(o.id, o.customerId, `Refund needed: ₹${inr(o.payment.received, false)} was received for ${o.piNo}.`);
    else if (o.payment.status === 'checking') this.person(o.id, 'accounts', `${o.piNo} was cancelled while reference ${o.payment.ref} was being checked. If the money arrived, refund it.`);
    this.say(o.customerId, reason.startsWith('Duplicate') ? 'Thank you. We will ignore the second copy; your first order stands.' : `${o.piNo || 'The order'} is cancelled.`, { orderId: o.id });
  }

  /* ================= every few seconds: retries and deadlines ================= */
  tick() {
    const t = this.now(), orders = Object.values(this.state.orders), sheet = this.sheetRest <= t;
    const work = orders.some(o => (o.stage === 'sheet' && o.retryAt && o.retryAt <= t) || (sheet && (o.stockTodo || o.dirty)) || (o.stage === 'pi_sent' && o.expires <= t))
      || this.state.messages.some(x => x.dir === 'out' && ((x.status === 'queued' && x.next <= t) || (x.status === 'unconfirmed' && x.next <= t)));
    if (!work) return Promise.resolve(false);
    return this.run(async () => {
      for (const o of orders) {
        if (o.stage === 'sheet' && o.retryAt && o.retryAt <= t) await this.checkStock(o);
        if (!sheet) { /* later */ } else if (o.stockTodo === 'consume') { await this.takeStock(o); await this.maybeInvoice(o); } else if (o.stockTodo === 'release') await this.freeStock(o);
        if (o.stage === 'pi_sent' && o.expires <= t) {
          if (o.payment.received > 0 || o.cutting.status !== 'none') { o.expires = t + this.state.settings.holdHours * HOUR; this.person(o.id, o.customerId, `${o.piNo} is overdue, but money was received or cutting has started. Please decide.`); continue; }
          this.touch(o, 'expired'); this.log(o.id, 'Order desk', 'Not paid in time. The fabric is free again.'); await this.freeStock(o);
          this.say(o.customerId, `${o.piNo} was not paid within ${this.state.settings.holdHours} hours, so the fabric is no longer reserved. To order again, please send the codes and metres.`, { orderId: o.id, key: `${o.id}:expired` });
        }
      }
      return true;
    });
  }

  /* ================= messages going out ================= */
  /* A key such as "ORD-0004:accounts:1" can only be used once, so no group ever gets the same notice twice. */
  say(chat, text, { orderId = null, key = null, doc = null } = {}) {
    if (key && this.state.messages.some(x => x.key === key)) return;
    this.state.messages.push({ id: ++this.state.seq.msg, ts: this.now(), chat, dir: 'out', from: this.company.name, text, orderId, key, doc, status: 'queued', tries: 0, next: this.now() });
  }
  async flush() {
    const stuck = new Set();                           // keep the order of messages inside each chat
    for (const x of this.state.messages.filter(y => y.dir === 'out')) {
      if (x.status === 'unconfirmed' && x.next <= this.now()) { x.status = 'failed'; x.error = 'WhatsApp did not confirm this message. Look in the chat before sending it again.'; this.log(x.orderId, 'WhatsApp', x.error); }
      if (x.status !== 'queued') continue;
      if (x.next > this.now() || stuck.has(x.chat)) { stuck.add(x.chat); continue; }
      x.tries++; x.status = 'sending'; await this.checkpoint(this.state);
      try {
        const r = await this.transport.send(x);
        x.status = r?.status || 'sent'; x.wamid = r?.wamid; x.error = null;
      } catch (e) {
        x.error = e.message;
        if (e.unconfirmed) { x.status = 'unconfirmed'; x.next = this.now() + 5 * MIN; }        // it may have arrived: never send blindly again
        else if (e.permanent || x.tries > RETRY.length) { x.status = 'failed'; this.log(x.orderId, 'WhatsApp', `Message to ${this.chatName(x.chat)} was not delivered after ${x.tries} ${x.tries > 1 ? 'tries' : 'try'}: ${e.message}`); }
        else { x.status = 'queued'; x.next = this.now() + RETRY[x.tries - 1]; stuck.add(x.chat); }
      }
      await this.checkpoint(this.state);
    }
    if (this.state.messages.length > 6000) this.state.messages.splice(0, 1000);
  }
  chatName(chat) { return { accounts: 'Accounts', cutting: 'Cutting' }[chat] || this.customer(chat)?.name || chat; }
  resend(id) { return this.run(async () => { const x = this.outgoing(id); if (x.status !== 'failed') throw new Error('Only failed messages can be sent again.'); Object.assign(x, { status: 'queued', tries: 0, next: this.now(), error: null }); this.log(x.orderId, 'Staff', `Sent the message to ${this.chatName(x.chat)} again.`); }); }
  markSent(id) { return this.run(async () => { const x = this.outgoing(id); x.status = 'sent'; x.byHand = true; x.error = null; this.log(x.orderId, 'Staff', `Message to ${this.chatName(x.chat)} shared from WhatsApp by hand.`); }); }
  outgoing(id) { const x = this.state.messages.find(y => y.id === id && y.dir === 'out'); if (!x) throw new Error('This message does not exist.'); return x; }
  /* "delivered", "read" or "failed", reported by WhatsApp later */
  report({ wamid, ref, status, error }) {
    return this.run(async () => {
      const x = this.state.messages.find(y => y.dir === 'out' && ((wamid && y.wamid === wamid) || (ref && String(y.id) === String(ref))));
      if (!x) return;
      const rank = { queued: 0, unconfirmed: 0, share: 0, sent: 1, delivered: 2, read: 3 };
      if (wamid) x.wamid = wamid;
      if (status === 'failed') { for (const k in x.done || {}) if (x.done[k] === wamid) delete x.done[k]; x.status = 'failed'; x.error = error || 'WhatsApp could not deliver this message.'; this.log(x.orderId, 'WhatsApp', `Message to ${this.chatName(x.chat)} failed: ${x.error}`); }
      else if ((rank[status] ?? -1) > (rank[x.status] ?? 0) || x.status === 'failed') x.status = status;
    });
  }

  /* ================= the Orders tab of the Google Sheet ================= */
  row(o) {
    const c = this.customer(o.customerId), t = o.items.length && o.items.every(i => i.rate > 0) ? this.sum(o).total / 100 : '';
    return { 'Order': o.id, 'PI No.': o.piNo || '', 'Customer': c.name, 'Fabrics': o.items.map(i => `${i.code} ${i.qty}m`).join(', '), 'Total (Rs)': t, 'Status': STAGES[o.stage],
      'Payment ref.': o.payment.ref || '', 'Payment': { none: '', checking: 'To verify', part: 'Part paid', rejected: 'Not found', verified: 'Verified' }[o.payment.status],
      'Cutting': { none: '', notified: 'Notified', hold: 'On hold', done: 'Cut', stopped: 'Stopped' }[o.cutting.status], 'Invoice No.': o.invoiceNo || '', 'Updated': new Date(o.updated + 5.5 * HOUR).toISOString().slice(0, 16).replace('T', ' ') };
  }
  async syncSheet() {
    if (this.sheetRest > this.now()) return;
    for (const o of Object.values(this.state.orders).filter(x => x.dirty)) {
      try { await this.sheet.saveOrder(this.row(o)); o.dirty = false; } catch { this.sheetRest = this.now() + RETRY[0]; return; }      // stays marked, goes out with the next tick
    }
  }
}
const round = n => Math.round(n * 100) / 100;
