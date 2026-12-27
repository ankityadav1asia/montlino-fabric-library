/**
 * MONTLINO order desk: the Google Sheet side.
 * Paste into Extensions > Apps Script of the stock sheet, run "setup" once, then Deploy > Web app
 * (execute as: me, access: anyone). The address and the token go into the .env file of the server.
 *
 * Tabs:  Stock   Code | Fabric | Stock (m) | Reserved (m) | Free (m) | Rate (Rs/m)
 *        Holds   Order | Code | Metres | Since          one row per reserved line, written only by this script
 *        Orders  one row per order, written only by this script
 * People edit Stock and Rate. Reserved and Free are formulas.
 */
var STOCK = 'Stock', HOLDS = 'Holds', ORDERS = 'Orders';

/** Run once by hand: makes a secret token and shows it in the execution log. */
function setup() {
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('TOKEN')) p.setProperty('TOKEN', Utilities.getUuid() + Utilities.getUuid());
  Logger.log('SHEET_TOKEN=' + p.getProperty('TOKEN'));
}

function doPost(e) {
  var out;
  try {
    var q = JSON.parse(e.postData.contents), token = PropertiesService.getScriptProperties().getProperty('TOKEN');
    if (!token || q.token !== token) throw new Error('Wrong token.');
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);                       // one change at a time: the same metres are never reserved twice
    try { out = { ok: true, data: run_(q) }; SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  } catch (err) { out = { ok: false, error: String(err.message || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function run_(q) {
  if (q.action === 'list') return list_();
  if (q.action === 'reserve') return reserve_(q.id, q.items);
  if (q.action === 'release') return dropHolds_(q.id);
  if (q.action === 'consume') return consume_(q.id);
  if (q.action === 'saveOrder') return saveOrder_(q.row);
  throw new Error('Unknown action.');
}

function tab_(name) { var s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name); if (!s) throw new Error('The tab "' + name + '" is missing.'); return s; }
function r2_(n) { return Math.round(n * 100) / 100; }
function rows_(sheet) { var v = sheet.getDataRange().getValues(); return v.slice(1); }
function code_(v) { return String(v).trim().toUpperCase(); }

function stock_() {
  var seen = {};
  return rows_(tab_(STOCK)).map(function (r, i) {
    var code = code_(r[0]); if (!code) return null;
    if (seen[code]) throw new Error(code + ' is in the Stock tab twice.'); seen[code] = true;
    if (typeof r[2] !== 'number' || r[2] < 0) throw new Error('The stock of ' + code + ' is not a number.');
    return { code: code, stock: r[2], rate: Number(r[5]) || 0, row: i + 2 };
  }).filter(String);
}
function held_(exceptId) {
  var sum = {};
  rows_(tab_(HOLDS)).forEach(function (r) { if (r[0] && r[0] !== exceptId) sum[code_(r[1])] = r2_((sum[code_(r[1])] || 0) + Number(r[2])); });
  return sum;
}
function list_() { var h = held_(); return stock_().map(function (s) { return { code: s.code, stock: s.stock, reserved: h[s.code] || 0, rate: s.rate }; }); }

/** All lines, or none. Calling it again for the same order replaces the earlier reservation. */
function reserve_(id, items) {
  if (!id || !items || !items.length) throw new Error('Nothing to reserve.');
  var stock = {}, held = held_(id); stock_().forEach(function (s) { stock[s.code] = s; });
  var lines = items.map(function (i) { var s = stock[i.code]; return { code: i.code, qty: i.qty, rate: s ? s.rate : 0, free: s ? r2_(s.stock - (held[i.code] || 0)) : 0 }; });
  var ok = lines.every(function (l) { return l.qty > 0 && l.free >= l.qty; });
  dropHolds_(id);
  if (ok) { var h = tab_(HOLDS), now = new Date(), next = h.getLastRow() + 1; room_(h, next + items.length - 1); h.getRange(next, 1, items.length, 4).setValues(items.map(function (i) { return [id, i.code, i.qty, now]; })); }
  return { ok: ok, lines: lines };
}
/** Writes the remaining rows back in one go: Google refuses to delete the last row under a frozen header. */
function dropHolds_(id) {
  var h = tab_(HOLDS), v = h.getDataRange().getValues().slice(1), keep = v.filter(function (r) { return r[0] && r[0] !== id; });
  if (keep.length === v.length) return true;
  h.getRange(2, 1, v.length, 4).clearContent();
  if (keep.length) h.getRange(2, 1, keep.length, 4).setValues(keep.map(function (r) { return r.slice(0, 4); }));
  return true;
}
function room_(sheet, lastRow) { var have = sheet.getMaxRows(); if (lastRow > have) sheet.insertRowsAfter(have, lastRow - have + 50); }
/** The cloth is cut: metres leave the stock. A second call finds no reservation and changes nothing. */
function consume_(id) {
  var mine = rows_(tab_(HOLDS)).filter(function (r) { return r[0] === id; }), stock = {};
  stock_().forEach(function (s) { stock[s.code] = s; });
  mine.forEach(function (r) { var s = stock[code_(r[1])]; if (!s) throw new Error(r[1] + ' is no longer in the Stock tab.'); });
  mine.forEach(function (r) { var s = stock[code_(r[1])]; s.stock = r2_(s.stock - Number(r[2])); tab_(STOCK).getRange(s.row, 3).setValue(s.stock); });
  return dropHolds_(id);
}
function saveOrder_(row) {
  var s = tab_(ORDERS), head = s.getRange(1, 1, 1, s.getLastColumn()).getValues()[0], v = rows_(s), at = -1;
  for (var i = 0; i < v.length; i++) if (v[i][0] === row.Order) at = i + 2;
  // a customer's text can never become a formula in the sheet
  var line = head.map(function (k) { var x = row[k]; return typeof x === 'string' && /^[=+\-@]/.test(x) ? "'" + x : x === undefined ? '' : x; });
  if (at < 0) { at = s.getLastRow() + 1; room_(s, at); }
  s.getRange(at, 1, 1, line.length).setValues([line]);
  return true;
}
