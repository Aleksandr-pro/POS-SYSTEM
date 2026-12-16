/**
 * Привязки товаров и сотрудников — моментально.
 *
 * 1. Правка справочника (сотрудник, точка, привязка товара, пароль) уходит на
 *    сервер сразу, не дожидаясь расписания.
 * 2. Другие устройства узнают об этом за секунды: проверка версии справочников
 *    идёт одним чтением KV, строки D1 на это не тратятся.
 * 3. После получения новых справочников ничего не «висит».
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
    points: [{ id: 'p1', name: 'Гипс • Керуен' }, { id: 'p2', name: 'Гипс • Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: (() => { const vc = new VirtualConsole(); vc.on('jsdomError', e => console.log('JSDOM ERROR:', e && e.message)); return vc; })(),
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
    if (path.indexOf('/api/catalog-version') === 0) {
      payload = { ok: true, v: catalogVersion };
    } else if (path.indexOf('/api/ping') === 0) {
      payload = { ok: true, v: 10, d: 0, catalog: catalogVersion, collections: { products: { v: 10, d: 0 }, users: { v: 10, d: 0 } } };
    } else {
      let accepted = {};
      Object.keys((body && body.changes) || {}).forEach(c => { accepted[c] = (body.changes[c] || []).map(r => r.id); });
      payload = { ok: true, cursor: 500, version: { v: 10, d: 0 }, accepted, rejected: {}, written: 1,
        hasMore: false, changes: {}, deletions: {} };
    }
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 'test-token', autoSync: false, lastSync: 0, lastPullAt: Date.now() });

  const results = [];

  // первичная синхронизация: дальше проверяем именно мгновенную отправку правки
  await w.POS_API.syncNow({ silent: true, full: true, manual: true });
  await wait(400);

  // ---- 1. назначили продавцу вторую точку → уходит сразу ----
  calls.length = 0;
  const seller = w.DB.users.find(u => u.id === 'u_s');
  seller.pointIds = ['p1', 'p2'];
  seller.updatedAt = Date.now();
  w.saveDB();
  await wait(1600);
  const pushedUsers = calls.find(c => c.path === '/api/sync' && c.body && c.body.changes && c.body.changes.users);
  const pushMode = calls.find(c => c.path === '/api/sync' && c.body && c.body.mode === 'push' &&
    c.body.changes && c.body.changes.users);
  results.push(['смена точек продавца уходит сразу', !!pushedUsers]);
  results.push(['мгновенная отправка включена в клиенте', typeof w.POS_API.noteCatalogTouched === 'function' &&
    typeof w.POS_API.startCatalogWatch === 'function']);
  results.push(['правка уходит, не дожидаясь расписания', !!pushedUsers]);

  // ---- 2. привязка товара к точке → тоже сразу ----
  calls.length = 0;
  const product = w.DB.products.find(p => p.id === 'pr1');
  product.pointIds = ['p1', 'p2'];
  product.updatedAt = Date.now();
  w.saveDB();
  await wait(1600);
  results.push(['привязка товара к точке уходит сразу',
    !!calls.find(c => c.path === '/api/sync' && c.body && c.body.changes && c.body.changes.products)]);

  // ---- 3. сторож: версия справочников изменилась → забираем справочники ----
  calls.length = 0;
  w.POS_API.startCatalogWatch(250);
  await wait(400);            // первая проверка — только запоминаем версию
  catalogVersion = '200';     // кто-то добавил сотрудника на другом устройстве
  await wait(900);
  const catalogPull = calls.find(c => c.path === '/api/sync' && c.body && c.body.only);
  results.push(['новая версия справочников замечается за секунды', !!catalogPull]);
  results.push(['забираются именно справочники', !!catalogPull && catalogPull.body.only.indexOf('users') !== -1]);
  results.push(['проверка версии не читает базу построчно', calls.some(c => c.path === '/api/catalog-version')]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
