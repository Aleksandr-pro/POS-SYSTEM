/**
 * Фото на 2G: продажа уходит сразу, снимок — позже, когда связь станет лучше.
 *
 * Главное правило: фото не теряется. Оно остаётся на устройстве, а очередь
 * напоминает синхронизации, что запись надо отправить ещё раз — уже со снимком.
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

  const payloads = [];
  let version = { v: 10, d: 5 };
  w.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    let accepted = {};
    if (path === '/api/sync' && opts && opts.body) {
      const sent = JSON.parse(opts.body);
      payloads.push(sent);
      Object.keys(sent.changes || {}).forEach(c => { accepted[c] = (sent.changes[c] || []).map(r => r.id); });
    }
    const payload = path.startsWith('/api/ping')
      ? { ok: true, v: version.v, d: version.d }
      : { ok: true, cursor: 1000, version, changes: {}, deletions: {}, accepted, rejected: {}, written: 0 };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 'test-token', autoSync: false, serverVersion: null, lastSync: 0 });

  // продажа с чеком-фотографией ~60 КБ
  const receipt = 'data:image/jpeg;base64,' + 'A'.repeat(60000);
  w.DB.sales.push({
    id: 's1', pointId: 'p1', total: 500, paid: 500, createdAt: Date.now(), updatedAt: Date.now(),
    items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 500 }], receipt
  });
  w.saveDB();

  // ---- 2G: снимок не отправляем ----
  Object.defineProperty(w.navigator, 'connection', { value: { effectiveType: '2g', type: 'cellular' }, configurable: true });
  await w.POS_API.syncNow({ silent: true, full: true });
  const on2g = payloads[payloads.length - 1];
  const sale2g = (on2g.changes.sales || [])[0] || {};
  const localSale = w.DB.sales.find(s => s.id === 's1');

  // ---- нормальная сеть: снимок доезжает ----
  Object.defineProperty(w.navigator, 'connection', { value: { effectiveType: '4g', type: 'wifi' }, configurable: true });
  version = { v: 11, d: 5 };
  await w.POS_API.syncNow({ silent: true });
  const on4g = payloads[payloads.length - 1];
  const sale4g = (on4g.changes.sales || [])[0] || {};

  // ---- очередь очищена ----
  await w.POS_API.syncNow({ silent: true });
  const queue = (w.DB._sync && w.DB._sync.photoQueue) || {};
  const queueLeft = Object.keys(queue.sales || {}).length;

  const results = [
    ['в запросе есть версия приложения', !!on2g.appVersion],
    ['в запросе есть платформа', !!on2g.platform],
    ['на 2G продажа уходит без снимка', !!sale2g.id && !sale2g.receipt],
    ['на 2G запись помечена «фото доедет позже»', sale2g.photoPending === true],
    ['фото осталось на устройстве', localSale && localSale.receipt === receipt],
    ['на хорошей сети снимок доезжает', !!sale4g.receipt && sale4g.receipt.length > 50000],
    ['после отправки очередь пуста', queueLeft === 0]
  ];
  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
