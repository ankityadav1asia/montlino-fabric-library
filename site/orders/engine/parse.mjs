/* Reads a WhatsApp message (English / Hinglish) and says what it is: an order, a payment reference,
 * a stock question, a cancellation, a yes / no, or none of these.
 *
 * Rule: never guess. Anything that can be read in two ways comes back as a "problem",
 * and the order desk asks the customer instead of booking the wrong cloth. */

const METRE = 'm|mt|mts|mtr|mtrs|meter|meters|metre|metres|मीटर|मी';
const OTHER = 'yards?|yds?|gaj|गज|cms?|mm|inch(?:es)?|ft|feet|pcs?|pieces?|suits?|sets?|rolls?|thaa?ns?|kgs?|lengths?';
const WORDS = { ek: 1, dedh: 1.5, do: 2, dhai: 2.5, teen: 3, char: 4, chaar: 4, panch: 5, paanch: 5, che: 6, chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const EACH = /^(each|dono|donon|teeno|teenon|charo|chaaro|sab|sabhi|har|all)$/;

export const PI_RE = /\bpi[\s\-/]*(\d{2}-\d{2})[\s\-/]*(\d{1,5})\b/i;
const round2 = n => Math.round(n * 100) / 100;

export function clean(text) {
  return String(text ?? '').normalize('NFKC')
    .replace(/[०-९]/g, d => '०१२३४५६७८९'.indexOf(d))
    .replace(/[‐-―−]/g, '-').replace(/\u00a0/g, ' ').replace(/[*_~]/g, ' ').trim();
}

export function parse(text, catalogue) {
  const raw = clean(text), low = raw.toLowerCase();
  const out = { kind: 'other', items: [], problems: [], notes: [], ref: null, amount: null, pi: null, yes: false, no: false, bareQty: null };
  if (!raw) return out;

  const pi = raw.match(PI_RE);
  if (pi) out.pi = `PI/${pi[1]}/${pi[2].padStart(4, '0')}`;
  out.yes = /^(1|y|yes|yes please|ha|haa+n?|haan? ?ji|ji|ok|okay|okey|theek hai|thik hai|confirm(ed)?|sahi hai|new order|naya order)[\s.!]*$/.test(low);
  out.no = /^(2|n|no|nahi+n?|nahi chahiye|na|cancel|mat bhejo|rehne do)[\s.!]*$/.test(low);
  out.skip = /^(skip|remove|hata do|hatao|chhod do|chod do)\b/.test(low);

  const codes = readItems(raw, catalogue, out);
  const pay = readPayment(raw, out);
  const cancel = /\bcancel\b|\bnahi chahiye\b|\bmat bhej/.test(low);
  const asks = /\?|\b(available|availability|avl|stock|rate|price|kitna|kitne|milega|hai kya|hai ky)\b/.test(low);

  if (out.ref || (pay && !codes)) out.kind = pay === 'later' && !out.ref ? 'other' : 'payment';
  else if (cancel) out.kind = 'cancel';
  else if (codes && asks) out.kind = 'enquiry';
  else if (codes || out.problems.length) out.kind = 'order';
  if (out.kind === 'enquiry') out.asked = [...new Set([...out.items, ...out.problems].map(x => x.code).filter(c => catalogue.some(f => f.code === c)))];
  out.asksRate = /\b(rate|price|discount|bhav)\b/.test(low);
  if (out.kind !== 'order' && out.kind !== 'enquiry') { out.mixed = out.items.length > 0; out.items = []; out.problems = []; }
  return out;
}

/* ---------- fabric codes and metres ---------- */
function readItems(raw, catalogue, out) {
  const known = new Map(catalogue.map(f => [f.code, f]));
  const prefixes = [...new Set(catalogue.map(f => f.code.split('-')[0].toLowerCase()))];
  let s = ' ' + raw.toLowerCase() + ' ';
  // numbers that are not metres: money, PI numbers, times and dates, long references
  s = s.replace(new RegExp(PI_RE.source, 'gi'), ' ')
    .replace(/(?:₹|\brs\.?|\binr|@|\brate|\bprice)\s*:?\s*[\d,]+(?:\.\d+)?(?:\s*\/-)?/g, ' ')
    .replace(/[\d,]+\s*\/-/g, ' ')
    .replace(/\b(?:grand\s+)?total\s*[:=-]?\s*\d+(?:\.\d+)?\s*(?:m|mtrs?|met(?:er|re)s?)?(?![a-z])/g, ' ')
    .replace(/\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm|baje|bje|days?|din|tarikh|st|nd|rd|th)\b/g, ' ')
    .replace(/\b(?=[a-z]*\d)[a-z0-9]{9,}\b/g, ' ');

  const token = new RegExp([
    `(?<code>\\b(?:${prefixes.join('|')})[\\s\\-_./#:]*(?<num>[0-9o]{1,3})(?![0-9a-z]))`,
    `(?<foreign>\\b(?!pi\\b|inv\\b|utr\\b|ref\\b|no\\b)[a-z]{2,4}-\\d{1,3}(?![0-9a-z]))`,
    `(?<twin>\\d+(?:\\.\\d+)?)\\s*-\\s*(?<twin2>\\d+(?:\\.\\d+)?)(?:\\s*(?:${METRE})(?![a-z\\u0900-\\u097f]))?`,
    `(?<frac>\\d+\\s*[/⁄]\\s*\\d+)`,
    `(?<n>\\d+(?:\\.\\d+)?|(?<![\\d.])\\.\\d+)\\s*(?:(?<m>${METRE})|(?<o>${OTHER}))?(?![a-z\\u0900-\\u097f])`,
    `(?:(?<half>saa?dhe)\\s+)?\\b(?<w>${Object.keys(WORDS).join('|')})\\s+(?:${METRE})(?![a-z\\u0900-\\u097f])`,
    `(?<sep>\\n|,|;|&|\\+|\\band\\b|\\baur\\b|\\bor\\b)`,
    `(?<word>[a-z]+)`
  ].join('|'), 'g');

  const chunks = [[]];
  let sawCode = false;
  for (const t of s.matchAll(token)) {
    const g = t.groups, cur = chunks[chunks.length - 1];
    if (g.code) {
      sawCode = true;
      const p = g.code.match(/^[a-z]+/)[0].toUpperCase(), n = g.num.replace(/o/g, '0');
      const code = `${p}-${String(Number(n)).padStart(2, '0')}`;
      if (/o/.test(g.num)) out.notes.push(`Read ${g.code.trim().toUpperCase()} as ${code} (letter O typed for zero).`);
      cur.push({ t: 'C', code, ok: known.has(code) });
    } else if (g.foreign) { sawCode = true; cur.push({ t: 'C', code: g.foreign.toUpperCase(), ok: false }); }
    else if (g.twin) cur.push(g.twin === g.twin2 ? { t: 'Q', qty: +g.twin, unit: 'm', each: true } : { t: 'Q', bad: true });
    else if (g.frac) cur.push({ t: 'Q', bad: true });
    else if (g.n) cur.push(g.o ? { t: 'Q', qty: +g.n, unit: g.o } : { t: 'Q', qty: +g.n, unit: g.m ? 'm' : '' });
    else if (g.w) cur.push({ t: 'Q', qty: WORDS[g.w] + (g.half ? .5 : 0), unit: 'm' });
    else if (g.sep) chunks.push([]);
    else if (EACH.test(g.word)) cur.push({ t: 'E' });
  }

  const lines = [];                                   // {code, ok, q: [quantities]}
  let open = [];                                      // codes still without metres
  let loose = [];                                     // metres still without a code
  const last = () => lines[lines.length - 1];
  for (const c of chunks) {
    const cs = c.filter(x => x.t === 'C').map(x => ({ ...x, q: [] })), qs = c.filter(x => x.t === 'Q');
    const each = c.some(x => x.t === 'E' || x.each);
    lines.push(...cs);
    if (each && qs.length === 1 && !qs[0].bad && (open.length || cs.length)) { [...open, ...cs].forEach(l => l.q.push(qs[0])); open = []; continue; }
    if (!cs.length) {                                 // "WLS-10" on one line, "3.5 mtr" on the next
      if (!qs.length) continue;
      if (open.length) { open.pop().q.push(...qs); }
      else if (last()) last().q.push(...qs);          // a second number after a finished line: unclear, so ask
      else loose.push(...qs);
      continue;
    }
    if (!qs.length) {
      if (loose.length && cs.length === 1) { cs[0].q.push(...loose); loose = []; } else open.push(...cs);
      continue;
    }
    if (cs.length === 1) cs[0].q.push(...qs);
    else {                                            // "WLS-12 5m WLS-03 3m" or "5m WLS-12 3m WLS-03"
      const order = c.filter(x => x.t !== 'E'), codeFirst = order[0].t === 'C';
      let i = -1, hold = [];
      for (const x of order) {
        if (x.t === 'C') { i++; if (!codeFirst) { cs[i].q.push(...hold); hold = []; } }
        else if (codeFirst) cs[i].q.push(x); else hold.push(x);
      }
      if (hold.length && cs[i]) cs[i].q.push(...hold);
      open.push(...cs.filter(l => !l.q.length));
    }
  }

  const sum = new Map();
  for (const l of lines) {
    const q = l.q[0];
    if (!l.ok) { out.problems.push({ type: 'unknown', code: l.code, qty: l.q.length === 1 && q.unit !== undefined && /^m?$/.test(q.unit) ? q.qty : null }); continue; }
    if (!l.q.length) out.problems.push({ type: 'metres', code: l.code });
    else if (l.q.length > 1 || q.bad || !(q.qty > 0)) out.problems.push({ type: 'unclear', code: l.code });
    else if (q.unit && q.unit !== 'm') out.problems.push({ type: 'unit', code: l.code, said: `${q.qty} ${q.unit}` });
    else {
      if (!q.unit) out.notes.push(`${l.code}: no unit written, read as metres.`);
      if (sum.has(l.code)) out.notes.push(`${l.code} was written twice; the metres were added together.`);
      sum.set(l.code, round2((sum.get(l.code) || 0) + q.qty));
    }
  }
  // a code can be complete once and incomplete once; the open question wins only if there is no quantity at all
  out.problems = out.problems.filter((p, i, a) => a.findIndex(x => x.code === p.code && x.type === p.type) === i && !(p.type === 'metres' && sum.has(p.code)));
  out.items = [...sum].map(([code, qty]) => ({ code, qty }));

  if (!lines.length && loose.length === 1 && loose[0].qty > 0 && /^m?$/.test(loose[0].unit ?? 'x')) out.bareQty = round2(loose[0].qty);
  if (!lines.length && loose.length && loose.some(q => q.unit === 'm')) {   // "5 mtr sand dune bhej do"
    const names = catalogue.filter(f => s.includes(f.name.toLowerCase())).sort((a, b) => b.name.length - a.name.length);
    const words = names.length ? names[0].name.split(' ') : [];
    const like = names.length ? catalogue.filter(f => words.every(w => f.name.includes(w))).slice(0, 4) : [];
    const wants = names.length || /\b(chahiye|bhej|bhejo|send|need|order|book|dispatch|wala|wali|fabric|cloth|kapda)\b/.test(s);
    if (wants) out.problems.push({ type: 'code', suggest: like.map(f => `${f.code} ${f.name}`) });
  }
  return sawCode;
}

/* ---------- payment reference ---------- */
function readPayment(raw, out) {
  const low = raw.toLowerCase();
  const strong = /\b(utr|rrn|neft|imps|rtgs|upi|txn|transaction|ref|reference)\b/.test(low);
  const word = strong || /\b(paid|payment|transferred|transfer|deposited|amount sent|paisa|paise|pay kar)\b/.test(low);
  const s = raw.replace(new RegExp(PI_RE.source, 'gi'), ' ');

  const amt = s.match(/(?:₹|\brs\.?|\binr)\s*:?\s*([\d,]+(?:\.\d{1,2})?)/i) || s.match(/\b(\d[\d,]*(?:\.\d{1,2})?)\s*\/-/)
    || (word && s.match(/\b(?:paid|payment(?: of)?|transferred|sent|amount)\s*:?\s*([\d,]{3,}(?:\.\d{1,2})?)(?![\da-z])/i));
  if (amt) { const n = Number(amt[1].replace(/,/g, '')); if (n > 0 && String(Math.trunc(n)).length <= 8) out.amount = n; }

  // UPI / IMPS: 12 digits. NEFT: 16 characters. RTGS: 22 characters.
  const tokens = s.toUpperCase().match(/\b[A-Z0-9]{10,22}\b/g) || [];
  const good = tokens.filter(t => {
    const digits = t.replace(/\D/g, '').length;
    if (/^\d+$/.test(t)) return t.length === 12 ? strong || word || !/^91[6-9]/.test(t) : strong && t.length > 10;
    return /^[A-Z]{4}/.test(t) && digits >= 6 && [16, 22].includes(t.length);
  });
  if (good.length && (word || good[0].length === raw.replace(/\s/g, '').length)) out.ref = good[0];
  if (out.ref) return true;
  if (!word) return false;
  return /\b(kal|tomorrow|later|karunga|karenge|karta hu|will|shaam|evening|baad)\b/.test(low) ? 'later' : true;
}
