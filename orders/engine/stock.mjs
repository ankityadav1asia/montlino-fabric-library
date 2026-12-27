/* A Google Sheet in memory, for the demo and the tests. The real one is orders/google-sheet/Code.gs: same five functions, same rules. */
const r2 = n => Math.round(n * 100) / 100;
export class DemoSheet {
  constructor(data, { offline = () => false } = {}) { this.data = data; this.offline = offline; data.holds ||= {}; data.orders ||= {}; }
  up() { if (this.offline()) throw new Error('The Google Sheet did not answer.'); }
  held(code, not) { return r2(Object.entries(this.data.holds).filter(([id]) => id !== not).flatMap(([, l]) => l).filter(l => l.code === code).reduce((s, l) => s + l.qty, 0)); }
  async list() { this.up(); return this.data.rows.map(r => ({ ...r, reserved: this.held(r.code) })); }
  async reserve(id, items) {
    this.up();
    const lines = items.map(i => { const r = this.data.rows.find(x => x.code === i.code); return { code: i.code, qty: i.qty, rate: r?.rate || 0, free: r ? r2(r.stock - this.held(i.code, id)) : 0 }; });
    const ok = lines.every(l => l.free >= l.qty);
    if (ok) this.data.holds[id] = items.map(i => ({ ...i })); else delete this.data.holds[id];
    return { ok, lines };
  }
  async release(id) { this.up(); delete this.data.holds[id]; }
  async consume(id) {
    this.up();
    for (const l of this.data.holds[id] || []) { const r = this.data.rows.find(x => x.code === l.code); r.stock = r2(r.stock - l.qty); }
    delete this.data.holds[id];
  }
  async saveOrder(row) { this.up(); this.data.orders[row.Order] = row; }
}
