/* Proforma Invoice and final invoice, drawn from the order. Both use the same lines and the same totals. */
import { Pdf } from './pdf.mjs';
import { inr, inWords, totals } from './money.mjs';

const IST = 5.5 * 36e5, MON = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
export const day = ts => { const d = new Date(ts + IST); return `${String(d.getUTCDate()).padStart(2, '0')} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
export const clock = ts => { const d = new Date(ts + IST), h = d.getUTCHours(); return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
export const fileName = (o, kind) => `${kind === 'invoice' ? o.invoiceNo : o.piNo || 'DRAFT-' + o.id}.pdf`.replace(/\//g, '-');

/* pictures: { 'WLS-12': Uint8Array of a JPEG }, optional */
export function makePdf(kind, order, customer, company, pictures = {}) {
  const inv = kind === 'invoice', sameState = customer.state_code === company.state_code;
  const T = totals(order.items, { gstPercent: company.gst_percent, sameState });
  const no = inv ? order.invoiceNo : order.piNo, title = inv ? 'TAX INVOICE' : 'PROFORMA INVOICE';
  const pdf = new Pdf(`${title} ${no || 'draft'}`), L = 40, R = pdf.width - 40, mute = '#6c675f', red = '#a5342e';
  const COL = { pic: L, code: L + 50, hsn: L + 272, qty: L + 356, rate: L + 432, amt: R };

  const top = first => {
    if (company.sample) { pdf.box(0, 0, pdf.width, 18, { fill: '#f3e7c7' }); pdf.text('SAMPLE WITH TEST DATA. NOT A VALID TAX DOCUMENT.', pdf.width / 2, 12, { size: 7.5, bold: true, color: '#735600', align: 'center', spacing: .6 }); }
    pdf.text(company.name, L, 58, { size: 17, bold: true, spacing: 5 });
    pdf.text(title, R, 52, { size: 13, bold: true, align: 'right', spacing: .8 });
    pdf.text(no || 'DRAFT, not approved yet', R, 67, { size: 10, align: 'right', color: no ? '#1c1b19' : red });
    if (!first) return 90;
    let y = pdf.paragraph(`${company.address}\nGSTIN ${company.gstin}  ·  State ${company.state} (${company.state_code})\n${[company.phone && 'WhatsApp ' + company.phone, company.email].filter(Boolean).join('  ·  ')}`, L, 74, 300, { size: 8, color: mute });
    y = Math.max(y, 100) + 6; pdf.line(L, y, R, y, { color: '#1c1b19' }); y += 18;
    const mid = 330, head = (t, x) => pdf.text(t, x, y, { size: 7, bold: true, color: mute, spacing: .8 });
    head('BILL TO', L); head('DETAILS', mid);
    pdf.text(customer.name, L, y + 15, { size: 11, bold: true });
    const yl = pdf.paragraph(`${customer.address}\nGSTIN ${customer.gstin}\nPlace of supply: ${customer.state} (${customer.state_code})`, L, y + 28, 260, { size: 8.5 });
    const rows = inv
      ? [['Invoice date', day(order.invoiceDate)], ['Proforma', `${order.piNo}, ${day(order.piDate)}`], ['Payment reference', order.payment.ref], ['Order', order.id]]
      : [['Date', day(order.piDate || order.created)], ['Pay before', order.payBy ? `${day(order.payBy)}, ${clock(order.payBy)}` : 'set on approval'], ['Order', order.id], ['Received', `${day(order.created)}, ${clock(order.created)}`]];
    let yr = y + 15; for (const [k, v] of rows) { pdf.text(k, mid, yr, { size: 8.5, color: mute }); pdf.text(v || '-', R, yr, { size: 8.5, align: 'right' }); yr += 13; }
    return Math.max(yl, yr) + 14;
  };
  const header = y => {
    pdf.box(L, y - 11, R - L, 18, { fill: '#efeae0' });
    const h = (t, x, align) => pdf.text(t, x, y + 1, { size: 7, bold: true, color: mute, align, spacing: .5 });
    h('FABRIC', L + 6); h('HSN', COL.hsn); h('METRES', COL.qty, 'right'); h('RATE / M', COL.rate, 'right'); h('AMOUNT (Rs)', COL.amt - 6, 'right');
    return y + 14;
  };

  let y = header(top(true));
  for (const l of T.lines) {
    if (y + 40 > pdf.height - 60) { pdf.addPage(); y = header(top(false)); }
    if (!(pictures[l.code] && pdf.jpeg(pictures[l.code], COL.pic, y, 40, 30))) pdf.box(COL.pic, y, 40, 30, { fill: '#e4dfd4' });
    pdf.text(l.code, COL.code, y + 12, { size: 9.5, bold: true, color: red }); pdf.text(l.name, COL.code, y + 24, { size: 9 });
    const mid = { size: 9.5, align: 'right' };
    pdf.text(company.hsn, COL.hsn, y + 18, { size: 9 }); pdf.text(l.qty.toFixed(2), COL.qty, y + 18, { ...mid, bold: true });
    pdf.text(inr(Math.round(l.rate * 100)), COL.rate, y + 18, mid); pdf.text(inr(l.amount), COL.amt - 6, y + 18, mid);
    y += 37; pdf.line(L, y - 3, R, y - 3);
  }
  if (y + 215 > pdf.height - 50) { pdf.addPage(); y = top(false); }
  y += 12;
  pdf.text(`Total ${T.metres.toFixed(2)} metres`, L, y, { size: 9, bold: true });
  let yt = y; const row = (k, v, o = {}) => { pdf.text(k, 350, yt, { size: 9, color: mute, ...o }); pdf.text(v, R - 6, yt, { size: 9, align: 'right', ...o }); yt += 14; };
  row('Taxable value', inr(T.sub)); T.tax.forEach(t => row(t.label, inr(t.amount))); if (T.roundOff) row('Round off', inr(T.roundOff));
  pdf.box(340, yt - 7, R - 340, 24, { fill: '#1c1b19' }); yt += 9; row(inv ? 'Total, paid' : 'Total to pay', `Rs ${inr(T.total)}`, { size: 11, bold: true, color: '#fffdf9' });
  let yn = pdf.paragraph(inWords(T.total), L, y + 16, 270, { size: 8.5, color: mute });
  y = Math.max(yn, yt) + 16;

  if (inv) {
    pdf.text('PAYMENT', L, y, { size: 7, bold: true, color: mute, spacing: .8 }); y += 14;
    for (const t of order.payment.tries.filter(t => t.ok)) { pdf.text(`Rs ${inr(t.amount)} received, reference ${t.ref}, verified ${day(t.at)}`, L, y, { size: 8.5 }); y += 13; }
    y += 8; pdf.text(`For ${company.name}`, R, y + 6, { size: 9, bold: true, align: 'right' }); pdf.text('Authorised signatory', R, y + 48, { size: 8.5, color: mute, align: 'right' });
  } else {
    pdf.text('PAY TO', L, y, { size: 7, bold: true, color: mute, spacing: .8 });
    pdf.text('NOTES', 330, y, { size: 7, bold: true, color: mute, spacing: .8 });
    const b = company.bank; pdf.paragraph(`${b.holder}\n${b.name}\nA/c ${b.account}\nIFSC ${b.ifsc}`, L, y + 14, 260, { size: 9 });
    pdf.paragraph(company.pi_notes, 330, y + 14, R - 330, { size: 8.5, color: mute });
  }
  pdf.pages.forEach((ops, i) => { const keep = pdf.ops; pdf.ops = ops; pdf.line(L, pdf.height - 38, R, pdf.height - 38); pdf.text(inv ? 'Made from the approved proforma invoice after payment and cutting were confirmed.' : 'This is a proforma invoice, not a tax invoice.', L, pdf.height - 25, { size: 7.5, color: mute }); pdf.text(`Page ${i + 1} of ${pdf.pages.length}`, R, pdf.height - 25, { size: 7.5, color: mute, align: 'right' }); pdf.ops = keep; });
  return pdf.bytes();
}
