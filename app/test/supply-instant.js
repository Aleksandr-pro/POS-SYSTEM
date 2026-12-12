/**
 * Поставка видна продавцу сразу:
 *  1. новая поставка и приход на склад попадают в мгновенный канал;
 *  2. сервер двигает версию справочников при приёме поставки/склада;
 *  3. устройства забирают именно поставки и склад, без чтения продаж.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const db = {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' },
      { id: 'u_s', username: 'seller1', fullName: 'Продавец', role: 'seller', pointIds: ['p1'], createdAt: 2 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }],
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

  const calls = [];
  let catalogVersion = '100';
  w.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: path.split('?')[0], body: body });
    let payload;
    if (path.indexOf('/api/catalog-version') === 0) payload = { ok: true, v: catalogVersion };
    else if (path.indexOf('/api/ping') === 0) payload = { ok: true, v: 10, d: 0, catalog: catalogVersion, collections: {} };
    else {
      let accepted = {};
      Object.keys((body && body.changes) || {}).forEach(c => { accepted[c] = (body.changes[c] || []).map(r => r.id); });
      payload = { ok: true, cursor: 500, version: { v: 10, d: 0 }, accepted: accepted, rejected: {}, written: 1, hasMore: false, changes: {}, deletions: {} };
    }
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 'test-token', autoSync: false, lastSync: 0, lastPullAt: Date.now() });

  const results = [];
  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');
  const worker = fs.readFileSync(__dirname + '/../cloudflare/worker.js', 'utf8');

  results.push(['поставки в мгновенном канале клиента', built.indexOf("'supplies', 'stock']") !== -1]);
  results.push(['склад в мгновенном канале клиента', /CATALOG_COLLECTIONS = \[[^\]]*'supplies', 'stock'\]/.test(built)]);
  results.push(['сервер двигает версию при поставке', /CATALOG_SET = \[[^\]]*'supplies', 'stock'\]/.test(worker)]);

  // отпечаток реагирует на поставку и на приход на склад
  const before = w.POS_API.catalogSignature();
  w.eval("DB.supplies.push({ id: 'sup1', pointId: 'p1', createdAt: Date.now(), updatedAt: Date.now(), qty: 10 })");
  const afterSupply = w.POS_API.catalogSignature();
  w.eval("DB.stock.push({ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: Date.now() + 5, history: [] })");
  const afterStock = w.POS_API.catalogSignature();
  results.push(['новая поставка меняет отпечаток', afterSupply !== before]);
  results.push(['приход на склад меняет отпечаток', afterStock !== afterSupply]);

  // отправка уходит сразу, с поставками в теле
  await w.POS_API.syncNow({ silent: true, full: true, manual: true });
  await wait(300);
  calls.length = 0;
  w.eval("DB.supplies.push({ id: 'sup2', pointId: 'p1', createdAt: Date.now(), updatedAt: Date.now(), qty: 5 })");
  w.saveDB();
  await wait(2500);
  const pushCall = calls.find(c => c.path === '/api/sync' && c.body && c.body.changes && c.body.changes.supplies);
  results.push(['поставка уходит на сервер сразу', !!pushCall]);

  // новое устройство забирает только нужное
  w.POS_API.startCatalogWatch(400);
  await wait(600);
  catalogVersion = '200';
  calls.length = 0;
  await wait(3000);
  const pullCall = calls.find(c => c.path === '/api/sync' && c.body && c.body.only);
  results.push(['другие устройства тянут поставки и склад', !!pullCall &&
    pullCall.body.only.indexOf('supplies') !== -1 && pullCall.body.only.indexOf('stock') !== -1]);
  results.push(['продажи при этом не читаются', !!pullCall && pullCall.body.only.indexOf('sales') === -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
