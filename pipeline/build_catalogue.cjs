#!/usr/bin/env node
/* MONTLINO – collection PDF catalogues.
 *
 *   node pipeline/build_catalogue.cjs            every collection in site/data/fabrics.json
 *   node pipeline/build_catalogue.cjs WLS        one collection
 *
 * The catalogue is laid out as an HTML document (kept next to the PDF so it can also be viewed
 * or printed from a browser) and rendered to an A4 PDF with headless Chromium.  It is rebuilt
 * from the library data on every run, so a new fabric is in the PDF the moment it is in the library.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const OUT = path.join(SITE, 'catalogues');
const db = JSON.parse(fs.readFileSync(path.join(SITE, 'data', 'fabrics.json'), 'utf8'));
const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'settings.json'), 'utf8'));
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const natural = (a, b) => a.code.localeCompare(b.code, undefined, { numeric: true });
// split into pages of at most n, balanced (6 → 3 + 3 rather than 4 + 2)
const chunk = (arr, n) => {
  const pages = Math.ceil(arr.length / n), out = [];
  for (let i = 0, start = 0; i < pages; i++) { const size = Math.ceil((arr.length - start) / (pages - i)); out.push(arr.slice(start, start + size)); start += size; }
  return out;
};

function html(c, fabrics) {
  const date = new Date(db.updated + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const siteUrl = (settings.site_url || '').replace(/\/$/, '');
  // series = weave + plain/patterned, in the order they appear in the range
  const seriesOf = f => `${f.weave} ${f.category === 'Solid' ? 'plains' : 'windowpanes, plaids & checks'}`.trim();
  const series = [];
  fabrics.forEach(f => { const s = seriesOf(f); let g = series.find(x => x.name === s); if (!g) series.push(g = { name: s, items: [] }); g.items.push(f); });
  const comps = [...new Set(fabrics.map(f => f.composition).filter(Boolean))];
  const widths = [...new Set(fabrics.map(f => f.width).filter(Boolean))].join(', ');
  const finishes = [...new Set(fabrics.map(f => f.finish).filter(Boolean))].join(', ');
  let looks = [];
  const lp = path.join(OUT, 'looks', `${c.id}-looks.json`);
  if (fs.existsSync(lp)) looks = JSON.parse(fs.readFileSync(lp, 'utf8'));
  const by = Object.fromEntries(fabrics.map(f => [f.code, f]));
  let pageNo = 1;
  const foot = () => `<footer><span>MONTLINO · ${esc(c.id)} · ${esc(c.name)}</span><span>${++pageNo}</span></footer>`;

  const cover = `<section class="page cover">
    <div class="cover-top"><div class="wordmark">MONTLINO</div><div class="eyebrow">Digital fabric catalogue</div></div>
    <div class="cover-mid">
      <div class="eyebrow accent">${esc(c.id)} Collection</div>
      <h1>${esc(c.name)}</h1>
      <p>${esc(c.tagline || '')}</p>
    </div>
    <div class="mosaic">${chunk(fabrics.slice(0, 40), 5).map(row => `<section>${row.map(f => `<div style="background-image:url('../${f.images.thumb}')"></div>`).join('')}</section>`).join('')}</div>
    <div class="cover-foot"><span>${fabrics.length} fabrics</span><span>${esc(widths)}${finishes ? ' · ' + esc(finishes) : ''}</span><span>${esc(date)}</span></div>
  </section>`;

  const index = list => `<table class="index"><thead><tr><th></th><th>Code</th><th>Fabric</th></tr></thead><tbody>${list.map(f =>
    `<tr><td><i style="background-image:url('../${f.images.thumb}')"></i></td><td class="code">${esc(f.code)}</td><td>${esc(f.name)}<small>${esc(f.weave)} · ${esc(f.category)}</small></td></tr>`).join('')}</tbody></table>`;

  const overview = `<section class="page">
    <header class="ph"><div class="eyebrow">The collection</div><h2>${esc(c.name)}</h2></header>
    <div class="cols">
      <div>
        <p class="lead">${esc(c.description || c.tagline || '')}</p>
        <table class="facts">
          <tr><th>Collection code</th><td>${esc(c.id)}</td></tr>
          <tr><th>Fabrics</th><td>${fabrics.length}</td></tr>
          ${c.season ? `<tr><th>Season</th><td>${esc(c.season)}</td></tr>` : ''}
          <tr><th>Width</th><td>${esc(widths) || '—'}</td></tr>
          <tr><th>Finish</th><td>${esc(finishes) || '—'}</td></tr>
          <tr><th>Compositions</th><td>${comps.map(esc).join('<br>')}</td></tr>
        </table>
        <p class="small">Images are digital reproductions of the physical swatches: each photograph is straightened to the grain,
        lighting is evened out, and the swatch label and loose lint are removed. Colour on screen and in print is indicative – please confirm against
        the physical swatch before cutting. Pattern repeats are approximate, measured against the swatch label (taken as ${esc(settings.label_width_cm)} cm wide).</p>
        ${siteUrl ? `<p class="small"><b>Online library &amp; suit builder:</b> ${esc(siteUrl)}</p>` : ''}
      </div>
      <div>
        ${index(fabrics.slice(0, 24))}
      </div>
    </div>${foot()}</section>` + chunk(fabrics.slice(24), 48).map(list => `<section class="page">
    <header class="ph"><div class="eyebrow">${esc(c.id)} · Index, continued</div><h2>${esc(c.name)}</h2></header>
    <div class="cols even">${chunk(list, Math.max(24, Math.ceil(list.length / 2))).map(l => `<div>${index(l)}</div>`).join('')}</div>${foot()}</section>`).join('');

  const fabricPages = series.map(g => chunk(g.items, 4).map((items, i, all) => `<section class="page">
    <header class="ph"><div class="eyebrow">${esc(c.id)} · ${esc(g.items[0].weave)}${all.length > 1 ? ` · ${i + 1} / ${all.length}` : ''}</div><h2>${esc(g.name.charAt(0).toUpperCase() + g.name.slice(1))}</h2></header>
    <div class="fab-grid">${items.map(f => `<article class="fab">
        <div class="img" style="background-image:url('../${f.images.swatch}')"></div>
        <div class="row1"><span class="code">${esc(f.code)}</span><span class="cat">${esc(f.weave)} · ${esc(f.category)}</span></div>
        <h3>${esc(f.name)}</h3>
        <div class="comp">${esc(f.composition)}</div>
        <div class="meta"><span>${esc(f.width)}${f.finish ? ' · ' + esc(f.finish) : ''}</span>${f.pattern_repeat_cm ? `<span>Repeat ≈ ${f.pattern_repeat_cm[0]} × ${f.pattern_repeat_cm[1]} cm</span>` : ''}
          <span class="pal">${f.palette.map(h => `<i style="background:${h}"></i>`).join('')}</span></div>
      </article>`).join('')}</div>${foot()}</section>`).join('')).join('');

  const lookPage = looks.length ? `<section class="page">
    <header class="ph"><div class="eyebrow">Suit builder</div><h2>Styled combinations</h2></header>
    <p class="lead narrow">Jackets and trousers from this collection, paired in the MONTLINO virtual suit builder. Any two fabrics can be combined the same way${siteUrl ? ` at ${esc(siteUrl)}/builder.html` : ' in the online builder'}.</p>
    <div class="looks">${looks.map(l => `<figure><div class="lk" style="background-image:url('${l.image}')"></div>
      <figcaption><div><b>Jacket</b><br><span class="code">${esc(l.jacket)}</span><br>${esc(by[l.jacket]?.name || '')}</div><div><b>Trousers</b><br><span class="code">${esc(l.trousers)}</span><br>${esc(by[l.trousers]?.name || '')}</div></figcaption></figure>`).join('')}</div>${foot()}</section>` : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MONTLINO – ${esc(c.id)} ${esc(c.name)} – Collection catalogue</title>
<style>
@font-face{font-family:'Cormorant Garamond';font-weight:500 600;src:url('../assets/fonts/CormorantGaramond.woff2') format('woff2');}
@font-face{font-family:'Montserrat';font-weight:400 700;src:url('../assets/fonts/Montserrat.woff2') format('woff2');}
@page{size:A4;margin:0}
*{box-sizing:border-box}
html,body{margin:0;background:#d9d5cc;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:'Montserrat',sans-serif;color:#1c1b19;font-size:9.5pt;line-height:1.5}
.page{width:210mm;height:297mm;background:#f5f2ec;position:relative;overflow:hidden;padding:17mm 16mm 18mm;page-break-after:always;break-after:page;margin:0 auto 8mm}
@media print{html,body{background:none}.page{margin:0}}
h1,h2,h3{font-family:'Cormorant Garamond',serif;font-weight:600;margin:0;line-height:1.05}
.eyebrow{font-size:7.5pt;font-weight:600;letter-spacing:.22em;text-transform:uppercase;color:#6c675f}
.eyebrow.accent,.code{color:#a5342e}
.code{font-weight:600;letter-spacing:.06em}
footer{position:absolute;left:16mm;right:16mm;bottom:9mm;display:flex;justify-content:space-between;font-size:7pt;letter-spacing:.16em;text-transform:uppercase;color:#8a847a;border-top:.3mm solid #dcd5c8;padding-top:3mm}
/* cover */
.cover{padding:0;display:flex;flex-direction:column;background:#1c1b19;color:#f5f2ec}
.cover-top{padding:20mm 18mm 0;display:flex;justify-content:space-between;align-items:baseline}
.wordmark{font-weight:600;letter-spacing:.42em;font-size:17pt}
.cover .eyebrow{color:#b9b2a5}
.cover-mid{padding:30mm 18mm 14mm}
.cover .eyebrow.accent{color:#e0907f}
.cover h1{font-size:60pt;letter-spacing:-.01em;margin:4mm 0 5mm}
.cover p{font-size:12pt;max-width:120mm;color:#d8d2c6;margin:0}
.mosaic{flex:1;display:flex;flex-direction:column;gap:1.2mm;padding:0 18mm;min-height:0}
.mosaic section{flex:1;display:flex;gap:1.2mm}
.mosaic div{flex:1;background-size:cover;background-position:center;border-radius:.8mm}
.cover-foot{display:flex;justify-content:space-between;padding:8mm 18mm 14mm;font-size:8pt;letter-spacing:.18em;text-transform:uppercase;color:#b9b2a5}
/* pages */
.ph{border-bottom:.3mm solid #cfc7b9;padding-bottom:5mm;margin-bottom:8mm}
.ph h2{font-size:30pt;margin-top:1.5mm}
.cols{display:grid;grid-template-columns:1fr 1.12fr;gap:11mm}
.lead{font-family:'Cormorant Garamond',serif;font-size:15pt;line-height:1.3;margin:0 0 7mm}
.lead.narrow{max-width:150mm;margin-bottom:7mm}
.small{font-size:7.8pt;color:#6c675f}
table{border-collapse:collapse;width:100%}
.facts th{text-align:left;font-weight:500;color:#6c675f;padding:2.2mm 4mm 2.2mm 0;white-space:nowrap;vertical-align:top;font-size:8.5pt}
.facts td{padding:2.2mm 0;font-size:9pt}
.facts tr+tr th,.facts tr+tr td{border-top:.25mm solid #dcd5c8}
.facts{margin-bottom:7mm}
.index th{text-align:left;font-size:7pt;letter-spacing:.16em;text-transform:uppercase;color:#6c675f;font-weight:600;padding:0 2mm 2mm 0}
.index td{padding:.95mm 2mm .95mm 0;line-height:1.25;border-top:.25mm solid #dcd5c8;font-size:8.3pt;vertical-align:middle}
.index td.code{white-space:nowrap;width:19mm}
.index small{display:block;font-size:6.6pt;color:#8a847a;letter-spacing:.03em}
.cols.even{grid-template-columns:1fr 1fr}
.index td:first-child{width:10mm}
.index i{display:block;width:8mm;height:6mm;border-radius:.7mm;background-size:cover;background-position:center}
.fab-grid{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:8mm 9mm;height:222mm}
.fab{display:flex;flex-direction:column;min-height:0}
.fab .img{flex:1;min-height:0;background-size:cover;background-position:center;border-radius:1.2mm;box-shadow:0 0 0 .2mm rgba(0,0,0,.12)}
.fab .row1{display:flex;justify-content:space-between;align-items:baseline;margin-top:3.2mm}
.fab .code{font-size:10.5pt}
.fab .cat{font-size:7pt;letter-spacing:.14em;text-transform:uppercase;color:#6c675f;font-weight:600}
.fab h3{font-size:18pt;margin:.6mm 0 1mm}
.fab .comp{font-size:8.6pt}
.fab .meta{display:flex;gap:4mm;align-items:center;font-size:7.6pt;color:#6c675f;margin-top:1.2mm;flex-wrap:wrap}
.pal{display:inline-flex;gap:1mm;margin-left:auto}
.pal i{width:3.4mm;height:3.4mm;border-radius:50%;box-shadow:0 0 0 .15mm rgba(0,0,0,.2)}
.looks{display:grid;grid-template-columns:1fr 1fr;gap:8mm 9mm}
.looks figure{margin:0;display:flex;gap:5mm;align-items:flex-end}
.lk{width:57mm;flex:none;aspect-ratio:2/3;background-size:cover;background-position:center;border-radius:1.2mm}
.looks figcaption{font-size:8.2pt;line-height:1.5;padding-bottom:2mm}
.looks figcaption div{margin-top:3mm}
.looks b{font-weight:600;letter-spacing:.1em;text-transform:uppercase;font-size:6.6pt;color:#6c675f}
</style></head><body>
${cover}${overview}${fabricPages}${lookPage}
</body></html>`;
}

(async () => {
  const force = process.argv.includes('--force');
  const want = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const targets = db.collections.filter(c => !want.length || want.includes(c.id));
  if (!targets.length) { console.error('No matching collection.'); process.exit(1); }
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  for (const c of targets) {
    const fabrics = db.fabrics.filter(f => f.collection === c.id).sort(natural);
    const htmlPath = path.join(OUT, `MONTLINO-${c.id}-Collection.html`);
    const pdfPath = path.join(OUT, `MONTLINO-${c.id}-Collection.pdf`);
    const doc = html(c, fabrics);
    // rebuild only when the content changed, so repeated runs do not churn a 9 MB binary in git
    const stampPath = path.join(OUT, `MONTLINO-${c.id}-Collection.sha256`);
    const stamp = crypto.createHash('sha256').update(doc).update(fs.readFileSync(__filename)).digest('hex');
    if (!force && fs.existsSync(pdfPath) && fs.existsSync(stampPath) && fs.readFileSync(stampPath, 'utf8').trim() === stamp) {
      console.log(`${c.id}: catalogue is up to date`);
      continue;
    }
    fs.writeFileSync(htmlPath, doc);
    fs.writeFileSync(stampPath, stamp + '\n');
    // print-size copies (about 200 dpi on A4) keep the PDF small enough to send on WhatsApp
    const small = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-'));
    execFileSync('python3', ['-c', `import cv2,sys
out=sys.argv[1]
for a in sys.argv[2:]:
    code,src=a.split('=',1); im=cv2.imread(src)
    cv2.imwrite(f'{out}/{code}.jpg',cv2.resize(im,(680,510),interpolation=cv2.INTER_AREA),[cv2.IMWRITE_JPEG_QUALITY,80,cv2.IMWRITE_JPEG_OPTIMIZE,1])`, small,
      ...fabrics.map(f => `${f.code}=${path.join(SITE, f.images.swatch)}`)]);
    await page.unrouteAll();
    await page.route('**/swatch.jpg', r => r.fulfill({ contentType: 'image/jpeg', body: fs.readFileSync(path.join(small, path.basename(path.dirname(new URL(r.request().url()).pathname)) + '.jpg')) }));
    await page.goto('file://' + htmlPath, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    // nothing may run into the page footer, however long the collection gets
    const over = await page.$$eval('.page:not(.cover)', ps => ps.flatMap((p, i) => { const f = p.querySelector('footer').getBoundingClientRect().top; return [...p.querySelectorAll('*:not(footer):not(footer *)')].some(e => e.getBoundingClientRect().bottom > f + 1) ? [i + 2] : []; }));
    if (over.length) throw new Error(`${c.id}: content runs over the footer on page ${over.join(', ')}`);
    await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, preferCSSPageSize: true });
    fs.rmSync(small, { recursive: true, force: true });
    const kb = Math.round(fs.statSync(pdfPath).size / 1024);
    console.log(`${c.id}: ${fabrics.length} fabrics → ${path.relative(ROOT, pdfPath)} (${kb} KB)`);
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
