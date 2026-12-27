/* Shared helpers for the MONTLINO library and suit builder */
const MONTLINO = (() => {
  let dbPromise = null;
  function loadDB() {
    if (!dbPromise) dbPromise = fetch('data/fabrics.json', { cache: 'no-cache' }).then(r => {
      if (!r.ok) throw new Error('Could not load the fabric library (' + r.status + ')');
      return r.json();
    });
    return dbPromise;
  }
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // "wls 2", "WLS-02", "wls02" all normalise to "wls2"
  const normCode = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/([a-z])0+(\d)/g, '$1$2');
  function toast(msg) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), 2200);
  }
  function whatsappLink(db, text) {
    const num = (db.contact && db.contact.whatsapp_number || '').replace(/\D/g, '');
    return 'https://wa.me/' + num + '?text=' + encodeURIComponent(text);
  }
  const siteUrl = path => new URL(path, location.href).href;
  const FIBRE_COLOURS = { Wool: '#8c6f52', Linen: '#c9b48a', Silk: '#b9a7c9', Lycra: '#7f8a94', Cotton: '#a9bfa0', Cashmere: '#b08f7a', Mohair: '#9a8f7c' };
  return { loadDB, esc, normCode, toast, whatsappLink, siteUrl, FIBRE_COLOURS };
})();
