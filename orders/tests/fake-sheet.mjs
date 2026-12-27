/* Runs the real google-sheet/Code.gs against a small stand-in for Google's spreadsheet service, including its two traps:
 * writing below the last grid row is an error, and so is a range without rows. */
import fs from 'node:fs';
import vm from 'node:vm';

export function fakeSheet(tabs, { token = 'secret', rows = 0 } = {}) {
  const sheets = Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, { v: v.map(r => [...r]), max: v.length + rows }]));
  const api = name => {
    const s = sheets[name]; if (!s) return null;
    const last = () => { let n = s.v.length; while (n && s.v[n - 1].every(x => x === '' || x === undefined)) n--; return n; };
    const width = Math.max(...s.v.map(r => r.length));
    return {
      getLastRow: last, getLastColumn: () => width, getMaxRows: () => s.max, insertRowsAfter: (_, n) => { s.max += n; },
      getDataRange: () => ({ getValues: () => s.v.slice(0, Math.max(1, last())).map(r => Array.from({ length: width }, (_, i) => r[i] ?? '')) }),
      getRange: (r, c, h = 1, w = 1) => {
        if (h < 1 || w < 1) throw new Error('The number of rows in the range must be at least 1.');
        if (r + h - 1 > s.max) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
        const each = f => { for (let i = 0; i < h; i++) { while (s.v.length < r + i) s.v.push([]); for (let j = 0; j < w; j++) f(s.v[r - 1 + i], c - 1 + j, i, j); } };
        return { getValues: () => { const o = Array.from({ length: h }, () => []); each((row, k, i, j) => { o[i][j] = row[k] ?? ''; }); return o; },
          setValues: v => { if (v.length !== h || v.some(x => x.length !== w)) throw new Error('The data does not match the range.'); each((row, k, i, j) => { row[k] = v[i][j]; }); },
          setValue: v => each((row, k) => { row[k] = v; }), clearContent: () => each((row, k) => { row[k] = ''; }) };
      }
    };
  };
  let locked = false;
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: api }), flush() {} }, Logger: { log() {} }, Utilities: { getUuid: () => 'x' },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => token, setProperty() {} }) },
    LockService: { getScriptLock: () => ({ waitLock() { if (locked) throw new Error('locked'); locked = true; }, releaseLock() { locked = false; } }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: t => ({ setMimeType: () => t }) }
  });
  vm.runInContext(fs.readFileSync(new URL('../google-sheet/Code.gs', import.meta.url), 'utf8'), ctx);
  return { sheets, post: body => ctx.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } }) };
}
export const HEAD = {
  Stock: ['Code', 'Fabric', 'Stock (m)', 'Reserved (m)', 'Free (m)', 'Rate (Rs/m)'], Holds: ['Order', 'Code', 'Metres', 'Since'],
  Orders: ['Order', 'PI No.', 'Customer', 'Fabrics', 'Total (Rs)', 'Status', 'Payment ref.', 'Payment', 'Cutting', 'Invoice No.', 'Updated']
};
