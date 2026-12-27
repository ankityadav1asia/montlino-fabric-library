/* A small PDF writer: text, lines, boxes and JPEG pictures on A4. No library, so it runs in any browser and in Node.
 * Units are points, y runs down from the top of the page. Text uses the PDF standard fonts, which have no rupee sign: write "Rs". */
const W = [`278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584 350 556 350 222 556 333 1000 556 556 333 1000 667 333 1000 350 611 350 350 222 222 333 333 350 556 1000 333 1000 500 333 944 350 500 667 278 333 556 556 556 556 260 556 333 737 370 556 584 333 737 333 400 584 333 333 333 556 537 278 333 333 365 556 834 834 834 611 667 667 667 667 667 667 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 556 556 556 556 556 556 889 500 556 556 556 556 278 278 278 278 556 556 556 556 556 556 556 584 611 556 556 556 556 500 556 500`, `278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584 350 556 350 278 556 500 1000 556 556 333 1000 667 333 1000 350 611 350 350 278 278 500 500 350 556 1000 333 1000 556 333 944 350 500 667 278 333 556 556 556 556 280 556 333 737 370 556 584 333 737 333 400 584 333 333 333 611 556 278 333 333 365 556 834 834 834 611 722 722 722 722 722 722 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 556 556 556 556 556 556 889 556 556 556 556 556 278 278 278 278 611 611 611 611 611 611 611 584 611 611 611 611 611 556 611 556`].map(s => s.split(' ').map(Number));
const HIGH = { '€': 128, '…': 133, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151 };
const code = ch => { const c = ch.codePointAt(0); return HIGH[ch] ?? (c >= 32 && c < 127 || c >= 160 && c < 256 ? c : 63); };
const n = x => Number(x.toFixed(2));
const rgb = h => [1, 3, 5].map(i => n(parseInt(h.slice(i, i + 2), 16) / 255)).join(' ');

export class Pdf {
  constructor(title) { this.title = title; this.pages = []; this.images = []; this.width = 595.28; this.height = 841.89; this.addPage(); }
  addPage() { this.ops = []; this.pages.push(this.ops); }
  textWidth(s, size, bold, spacing = 0) { return [...String(s)].reduce((w, c) => w + W[bold ? 1 : 0][code(c) - 32] * size / 1000 + spacing, 0); }
  text(s, x, y, { size = 9, bold = false, color = '#1c1b19', align = 'left', spacing = 0 } = {}) {
    s = String(s); const w = align === 'left' ? 0 : this.textWidth(s, size, bold, spacing);
    if (align === 'right') x -= w; if (align === 'center') x -= w / 2;
    const esc = [...s].map(code).map(c => c === 40 || c === 41 || c === 92 ? '\\' + String.fromCharCode(c) : c > 126 ? '\\' + c.toString(8).padStart(3, '0') : String.fromCharCode(c)).join('');
    this.ops.push(`BT /F${bold ? 2 : 1} ${size} Tf ${rgb(color)} rg ${spacing} Tc ${n(x)} ${n(this.height - y)} Td (${esc}) Tj ET`);
  }
  /* returns the y below the last line */
  paragraph(s, x, y, width, { lead = 1.4, ...o } = {}) {
    const size = o.size || 9;
    for (const part of String(s).split('\n')) {
      let line = '';
      for (const word of part.split(' ')) {
        if (line && this.textWidth(line + ' ' + word, size, o.bold) > width) { this.text(line, x, y, o); y += size * lead; line = word; } else line = line ? line + ' ' + word : word;
      }
      this.text(line, x, y, o); y += size * lead;
    }
    return y;
  }
  line(x1, y1, x2, y2, { color = '#e1dbd0', width = .7 } = {}) { this.ops.push(`${rgb(color)} RG ${width} w ${n(x1)} ${n(this.height - y1)} m ${n(x2)} ${n(this.height - y2)} l S`); }
  box(x, y, w, h, { fill, stroke } = {}) { if (fill) this.ops.push(`${rgb(fill)} rg ${n(x)} ${n(this.height - y - h)} ${n(w)} ${n(h)} re f`); if (stroke) this.ops.push(`${rgb(stroke)} RG .7 w ${n(x)} ${n(this.height - y - h)} ${n(w)} ${n(h)} re S`); }
  /* a JPEG, cropped to fill the box */
  jpeg(bytes, x, y, w, h) {
    let i = 2, size = null;
    while (i < bytes.length && bytes[i] === 0xff) {                       // find the picture size in the file
      const mark = bytes[i + 1], len = bytes[i + 2] * 256 + bytes[i + 3];
      if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) { size = [bytes[i + 7] * 256 + bytes[i + 8], bytes[i + 5] * 256 + bytes[i + 6], bytes[i + 9]]; break; }
      i += 2 + len;
    }
    if (!size || size[2] !== 3) return false;
    let k = this.images.findIndex(m => m.bytes === bytes); if (k < 0) k = this.images.push({ bytes, w: size[0], h: size[1] }) - 1;
    const s = Math.max(w / size[0], h / size[1]), iw = size[0] * s, ih = size[1] * s, by = this.height - y - h;
    this.ops.push(`q ${n(x)} ${n(by)} ${n(w)} ${n(h)} re W n ${n(iw)} 0 0 ${n(ih)} ${n(x - (iw - w) / 2)} ${n(by - (ih - h) / 2)} cm /I${k} Do Q`);
    return true;
  }
  bytes() {
    const enc = s => Uint8Array.from(s, c => c.charCodeAt(0)), parts = [], at = []; let pos = 0;
    const put = b => { b = typeof b === 'string' ? enc(b) : b; parts.push(b); pos += b.length; };
    const obj = (id, body) => { at[id] = pos; put(`${id} 0 obj\n`); [].concat(body).forEach(put); put('\nendobj\n'); };
    const P = this.pages.length, img = 6, first = img + this.images.length, esc = s => [...s].map(c => String.fromCharCode(code(c))).join('').replace(/[()\\]/g, '\\$&');
    put('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Count ${P} /Kids [${this.pages.map((_, i) => `${first + i * 2} 0 R`).join(' ')}] >>`);
    ['Helvetica', 'Helvetica-Bold'].forEach((f, i) => obj(3 + i, `<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
    obj(5, `<< /Title (${esc(this.title)}) /Producer (MONTLINO order desk) >>`);
    this.images.forEach((m, i) => obj(img + i, [`<< /Type /XObject /Subtype /Image /Width ${m.w} /Height ${m.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${m.bytes.length} >>\nstream\n`, m.bytes, '\nendstream']));
    this.pages.forEach((ops, i) => {
      const body = ops.join('\n'), id = first + i * 2;
      obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width} ${this.height}] /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${this.images.map((_, k) => `/I${k} ${img + k} 0 R`).join(' ')} >> >> >>`);
      obj(id + 1, `<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
    });
    const start = pos, count = first + P * 2;
    put(`xref\n0 ${count}\n0000000000 65535 f \n${Array.from({ length: count - 1 }, (_, i) => String(at[i + 1]).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${count} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${start}\n%%EOF\n`);
    const out = new Uint8Array(pos); let o = 0; for (const b of parts) { out.set(b, o); o += b.length; }
    return out;
  }
}
