/* Money is counted in whole paise so that no total is ever off by a rounding error. */
export const paise = rupees => Math.round(Number(rupees) * 100);
export const inr = (p, dec = true) => (p < 0 ? '-' : '') + (Math.abs(p) / 100).toLocaleString('en-IN', { minimumFractionDigits: dec ? 2 : 0, maximumFractionDigits: dec ? 2 : 0 });

/* Same state: CGST + SGST. Other state: IGST. */
export function totals(items, { gstPercent, sameState }) {
  const lines = items.map(i => ({ ...i, amount: Math.round(paise(i.rate) * Math.round(i.qty * 100) / 100) }));
  const sub = lines.reduce((s, l) => s + l.amount, 0);
  const half = Math.round(sub * gstPercent / 200);
  const tax = sameState
    ? [{ label: `CGST ${gstPercent / 2}%`, amount: half }, { label: `SGST ${gstPercent / 2}%`, amount: half }]
    : [{ label: `IGST ${gstPercent}%`, amount: Math.round(sub * gstPercent / 100) }];
  const exact = sub + tax.reduce((s, t) => s + t.amount, 0), total = Math.round(exact / 100) * 100;
  return { lines, sub, tax, roundOff: total - exact, total, metres: Math.round(items.reduce((s, i) => s + i.qty * 100, 0)) / 100 };
}

const ONES = ' One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve Thirteen Fourteen Fifteen Sixteen Seventeen Eighteen Nineteen'.split(' ');
const TENS = '  Twenty Thirty Forty Fifty Sixty Seventy Eighty Ninety'.split(' ');
const below100 = n => n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
export function inWords(p) {
  let n = Math.floor(p / 100); const ps = p % 100, out = [];
  if (!n) out.push('Zero');
  if (n >= 1e7) { out.push(inWords(Math.floor(n / 1e7) * 100).replace(/^Rupees | Only$/g, ''), 'Crore'); n %= 1e7; }
  for (const [v, w] of [[1e5, 'Lakh'], [1e3, 'Thousand'], [100, 'Hundred']]) if (n >= v) { out.push(below100(Math.floor(n / v)), w); n %= v; }
  if (n) out.push(below100(n));
  return `Rupees ${out.join(' ')}${ps ? ` and ${below100(ps)} Paise` : ''} Only`;
}

/* 27 Dec 2026 -> "26-27": the Indian financial year, April to March, in India's time zone. */
export function finYear(ts) {
  const d = new Date(ts + 5.5 * 36e5), y = d.getUTCFullYear() - (d.getUTCMonth() < 3 ? 1 : 0);
  return `${String(y).slice(2)}-${String(y + 1).slice(2)}`;
}
