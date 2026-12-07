/**
 * Снимки ездят ссылками: в записи — короткая ссылка, сам снимок в хранилище.
 *
 * Главное правило: на устройстве снимок остаётся. Перед отправкой он только
 * копируется в хранилище, а после получения ссылки — скачивается к себе, чтобы
 * фото открывалось и без интернета.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' }],
    points: [{ id: 'p1', name: 'Гипс • Skay' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      window.matchMedia = window.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;
  await wait(1800);

  const KEY = 'p:' + 'b'.repeat(64);
  const PHOTO_URL = 'https://srv.test/api/photos/' + KEY;
  const payloads = [];
  const uploads = [];

  w.fetch = async (url, opts) => {
    const full = String(url);
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/photos' && opts && opts.method === 'POST') {
      const sent = JSON.parse(opts.body);
      uploads.push(sent.data.length);
      const text = JSON.stringify({ ok: true, key: KEY, url: PHOTO_URL });
      return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
    }
    if (path.indexOf('/api/photos/') === 0) {
      const bytes = Buffer.from('downloaded-photo');
      return {
        ok: true, status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      };
    }
    let accepted = {};
    if (path === '/api/sync' && opts && opts.body) {
      const sent = JSON.parse(opts.body);
      payloads.push(sent);
      Object.keys(sent.changes || {}).forEach(c => { accepted[c] = (sent.changes[c] || []).map(r => r.id); });
    }
    const payload = {
      ok: true, cursor: 1000, version: { v: 10, d: 5 }, accepted, rejected: {}, written: 0, hasMore: false,
      changes: { sales: [{ id: 's2', pointId: 'p1', total: 900, createdAt: 2, updatedAt: 3, items: [], receipt: PHOTO_URL }] },
      deletions: {}
    };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 'test-token', autoSync: false, serverVersion: null, lastSync: 0 });

  const receipt = 'data:image/jpeg;base64,' + 'A'.repeat(60000);
  w.DB.sales.push({
    id: 's1', pointId: 'p1', total: 500, createdAt: Date.now(), updatedAt: Date.now(),
    items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 500 }], receipt
  });
  w.saveDB();

  await w.POS_API.syncNow({ silent: true, full: true });
  const sent = payloads[payloads.length - 1];
  const sale = (sent.changes.sales || []).find(s => s.id === 's1') || {};
  const localSale = w.DB.sales.find(s => s.id === 's1');

  await wait(1200);
  const downloaded = w.DB.sales.find(s => s.id === 's2') || {};

  const results = [
    ['снимок загружен в хранилище', uploads.length === 1],
    ['в записи ушла короткая ссылка', /^https:\/\/srv\.test\/api\/photos\/p:[a-f0-9]{64}$/.test(sale.receipt || ''), String(sale.receipt).slice(0, 40)],
    ['запись стала лёгкой — не сотни килобайт', (sale.receipt || '').length < 200],
    ['на устройстве снимок остался целым', localSale && localSale.receipt === receipt],
    ['снимок по ссылке скачался к себе', typeof downloaded.receipt === 'string' && downloaded.receipt.indexOf('data:image/jpeg;base64,') === 0]
  ];
  let bad = 0;
  results.forEach(([n, c, extra]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra && !c ? ' — ' + extra : '')); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
