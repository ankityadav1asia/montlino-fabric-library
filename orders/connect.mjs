/* The two live connections: WhatsApp Cloud API (Meta) and the Google Sheet. No packages needed, Node 20 or newer. */
import { createHmac, timingSafeEqual } from 'node:crypto';

const PDF_MIME = 'application/pdf';

const timed = async (url, opt = {}, ms = 15000) => {
  try { return await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) }); }
  catch (e) { const x = new Error(e.name === 'TimeoutError' ? 'No answer in time.' : 'No connection.'); x.timeout = e.name === 'TimeoutError'; throw x; }
};

/* ---------- Google Sheet, through the Apps Script web app in google-sheet/Code.gs ---------- */
export class GoogleSheet {
  constructor(url, token) { this.url = url; this.token = token; }
  async call(action, body = {}) {
    let r, d;
    try { r = await timed(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: this.token, action, ...body }) }, 30000); d = JSON.parse(await r.text()); }
    catch { throw new Error('The Google Sheet did not answer.'); }
    if (!d.ok) throw new Error(`Google Sheet: ${d.error}`);
    return d.data;
  }
  list() { return this.call('list'); }
  reserve(id, items) { return this.call('reserve', { id, items }); }
  release(id) { return this.call('release', { id }); }
  consume(id) { return this.call('consume', { id }); }
  saveOrder(row) { return this.call('saveOrder', { row }); }
}

/* ---------- WhatsApp Cloud API ---------- */
export class WhatsApp {
  /* to: { c1: ['9198...'], accounts: ['9198...', ...], cutting: [...] } or a group: { c1: [{ group: 'id' }] } */
  constructor({ phoneId, token, version = 'v23.0', base = 'https://graph.facebook.com', to, makeFile, template }) { Object.assign(this, { phoneId, token, base: `${base}/${version}/${phoneId}`, to, makeFile, template }); }

  async post(path, body, headers = {}) {
    let r;
    try { r = await timed(`${this.base}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${this.token}`, ...headers }, body }); }
    catch (e) { e.unconfirmed = e.timeout && path === 'messages'; throw e; }              // sent or not? nobody knows, so never repeat blindly
    const d = await r.json().catch(() => ({}));
    if (r.ok) return d;
    const x = new Error(`WhatsApp: ${d.error?.error_data?.details || d.error?.message || 'error ' + r.status}`);
    x.code = d.error?.code;
    x.permanent = r.status >= 400 && r.status < 500 && r.status !== 429 && ![4, 80007, 130429, 131056].includes(x.code);   // rate limits are worth another try
    throw x;
  }
  async upload(file) {
    const f = new FormData(); f.set('messaging_product', 'whatsapp'); f.set('type', PDF_MIME); f.set('file', new Blob([file.bytes], { type: PDF_MIME }), file.name);
    return (await this.post('media', f)).id;
  }
  /* One message can go to several people (Accounts, Cutting). Those already reached are remembered in x.done, so a retry skips them. */
  async send(x) {
    const to = this.to[x.chat] || [];
    if (!to.length) throw Object.assign(new Error('No WhatsApp number or group is set for this chat in config.json.'), { permanent: true });
    const file = x.doc ? this.makeFile(x) : null, media = file ? await this.upload(file) : null;
    x.done ||= {};
    for (const t of to) {
      const id = typeof t === 'string' ? t : t.group; if (x.done[id]) continue;
      const head = { messaging_product: 'whatsapp', recipient_type: typeof t === 'string' ? 'individual' : 'group', to: id, biz_opaque_callback_data: String(x.id) };
      const body = media ? { type: 'document', document: { id: media, filename: file.name, caption: x.text } } : { type: 'text', text: { body: x.text, preview_url: false } };
      let d;
      try { d = await this.post('messages', JSON.stringify({ ...head, ...body }), { 'content-type': 'application/json' }); }
      catch (e) {
        if (e.code !== 131047 || !this.template) throw e;                                 // outside the 24-hour window only an approved template may be sent
        d = await this.post('messages', JSON.stringify({ ...head, type: 'template', template: { name: this.template.name, language: { code: this.template.language },
          components: [...(media ? [{ type: 'header', parameters: [{ type: 'document', document: { id: media, filename: file.name } }] }] : []), { type: 'body', parameters: [{ type: 'text', text: x.text.replace(/\s*\n\s*/g, ' · ').slice(0, 900) }] }] } }), { 'content-type': 'application/json' });
      }
      x.done[id] = d.messages?.[0]?.id || true;
    }
    return { status: 'sent', wamid: Object.values(x.done).find(v => typeof v === 'string') };
  }
}

/* Is this really Meta calling? The signature is made with the app secret over the exact bytes received. */
export function signed(raw, header, secret) {
  const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex')), got = Buffer.from(String(header || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/* Webhook body -> plain events. phoneId: other numbers on the same Meta app are not ours to answer. */
export function readWebhook(body, phoneId) {
  const out = { messages: [], statuses: [] };
  for (const e of body.entry || []) for (const c of e.changes || []) {
    const v = c.value || {};
    if (c.field !== 'messages' || v.metadata?.phone_number_id !== phoneId) continue;
    for (const m of v.messages || []) {
      const text = m.text?.body ?? m.button?.text ?? m.image?.caption ?? m.document?.caption ?? '';
      if (!text && !['image', 'document', 'video', 'audio'].includes(m.type)) continue;    // reactions, stickers, system notes
      out.messages.push({ wamid: m.id, from: m.from, group: m.group_id || null, text, media: ['image', 'document', 'video', 'audio'].includes(m.type) ? m.type : undefined, name: v.contacts?.find(k => k.wa_id === m.from)?.profile?.name });
    }
    for (const s of v.statuses || []) out.statuses.push({ wamid: s.id, ref: s.biz_opaque_callback_data, status: s.status, error: s.errors?.[0] && (s.errors[0].error_data?.details || s.errors[0].title) });
  }
  return out;
}
