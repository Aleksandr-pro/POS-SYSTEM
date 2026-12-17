/**
 * Расписание синхронизации: своё отправляем часто, чужое забираем редко.
 *
 * Проверяем, что экономия не превращается в потерю данных:
 *  1. свои изменения уходят сразу и именно в режиме «только отправка»;
 *  2. пока не пришло время — забираем только дешёвый пинг;
 *  3. по расписанию данные забираются;
 *  4. изменение справочников (товары, цены) забирается сразу;
 *  5. кнопка «обновить» пробивает и расписание, и предохранитель;
 *  6. при исчерпанном дневном бюджете автоматические чтения встают.
 */
const fs = require('fs');
const path = require('path');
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

  const calls = [];
  let catalogVersion = 100;
  let dataVersion = 100;
  w.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: path.split('?')[0], body: body, query: path });
    let payload;
    if (path.indexOf('/api/ping') === 0) {
      payload = {
        ok: true, v: dataVersion, d: 0,
        collections: {
          products: { v: catalogVersion, d: 0 }, points: { v: 50, d: 0 },
          categories: { v: 50, d: 0 }, users: { v: 50, d: 0 }, settings: { v: 50, d: 0 },
          sales: { v: dataVersion, d: 0 }, stock: { v: dataVersion, d: 0 }
        }
      };
    } else {
      let accepted = {};
      Object.keys((body && body.changes) || {}).forEach(c => { accepted[c] = (body.changes[c] || []).map(r => r.id); });
      const pulled = body && body.mode === 'push' ? {} : { sales: [] };
      payload = {
        ok: true, cursor: 5000, version: { v: dataVersion, d: 0 },
        collections: { products: { v: catalogVersion, d: 0 }, points: { v: 50, d: 0 }, categories: { v: 50, d: 0 },
          users: { v: 50, d: 0 }, settings: { v: 50, d: 0 }, sales: { v: dataVersion, d: 0 } },
        accepted, rejected: {}, written: 1, hasMore: false, changes: pulled, deletions: {}
      };
    }
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  w.POS_API.saveServerConfig({
    url: 'https://srv.test', token: 'test-token', autoSync: false,
    serverVersion: null, lastSync: 0, lastPullAt: 0, readRows: null, catalogVer: null
  });

  const syncCalls = () => calls.filter(c => c.path === '/api/sync');
  const pingCalls = () => calls.filter(c => c.path === '/api/ping');
  const results = [];

  // первичное наполнение: полный снимок
  await w.POS_API.syncNow({ silent: true, full: true, manual: true });
  results.push(['первый запуск забирает данные полностью', syncCalls().length === 1 && syncCalls()[0].body.mode === undefined]);
  w.POS_API.saveServerConfig({ serverVersion: { v: dataVersion, d: 0 }, catalogVer: { products: { v: catalogVersion, d: 0 }, points: { v: 50, d: 0 }, categories: { v: 50, d: 0 }, users: { v: 50, d: 0 }, settings: { v: 50, d: 0 }, sales: { v: dataVersion, d: 0 } } });

  // ---- 1. свои изменения уходят сразу, в режиме «только отправка» ----
  calls.length = 0;
  w.DB.sales.push({ id: 's1', pointId: 'p1', total: 500, createdAt: Date.now(), updatedAt: Date.now(), items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 500 }] });
  w.saveDB();
  await w.POS_API.syncNow({ silent: true });
  results.push(['своя продажа уходит сразу — режим «только отправка»', syncCalls().length === 1 && syncCalls()[0].body.mode === 'push']);
  results.push(['при отправке сервер не отдаёт данные (чтений нет)', !syncCalls()[0].body.only && syncCalls()[0].body.mode === 'push']);
  results.push(['после отправки в очереди пусто', w.POS_API.pendingCount() === 0]);

  // ---- 2. пока не время — только пинг ----
  await wait(1500);   // даём мгновенной отправке правок завершиться
  calls.length = 0;
  await w.POS_API.syncNow({ silent: true });
  // полной выборки нет: только пинг и, при смене версии, лёгкие справочники
  results.push(['не время забирать — только дешёвый пинг',
    !syncCalls().some(c => c.body && !c.body.only && c.body.mode !== 'push') && pingCalls().length >= 1]);

  // ---- 3. изменение справочника забирается сразу ----
  calls.length = 0;
  catalogVersion = 200;
  dataVersion = 200;                 // в жизни правка товара двигает и общую версию
  await w.POS_API.syncNow({ silent: true });
  const catalogPull = syncCalls().find(c => c.body.only);
  results.push(['правка товара/цены забирается сразу', !!catalogPull]);
  results.push(['забираются только справочники', !!catalogPull && catalogPull.body.only.indexOf('products') !== -1 && catalogPull.body.only.indexOf('sales') === -1]);

  // ---- 4. по расписанию данные забираются ----
  calls.length = 0;
  w.POS_API.saveServerConfig({ lastPullAt: Date.now() - 3 * 60 * 60 * 1000 });
  await w.POS_API.syncNow({ silent: true });
  const dataPull = syncCalls().find(c => !c.body.only && c.body.mode === undefined);
  results.push(['через 2 часа данные забираются по расписанию', !!dataPull]);
  results.push(['при получении запрашиваются версии коллекций', !!dataPull && dataPull.body.versions === true]);

  // ---- 5. предохранитель: дневной бюджет исчерпан ----
  calls.length = 0;
  const today = new Date();
  const stamp = today.getFullYear() + '-' + (today.getMonth() + 1) + '-' + today.getDate();
  // порог берём из самого кода: на тарифе Paid он поднят, но тормоз обязан работать
  const HARD = Number((fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8')
    .match(/READ_HARD_LIMIT = (\d+)/) || [])[1]) || 120000;
  w.POS_API.saveServerConfig({ readRows: { day: stamp, rows: HARD + 1000 }, lastPullAt: Date.now() - 5 * 60 * 60 * 1000 });
  await w.POS_API.syncNow({ silent: true });
  results.push(['исчерпан бюджет — автоматические чтения встали', syncCalls().filter(c => c.body.mode === undefined && !c.body.only).length === 0]);

  // ---- 6. кнопка пробивает и расписание, и предохранитель ----
  calls.length = 0;
  await w.POS_API.syncNow({ silent: true, manual: true });
  results.push(['кнопка «обновить» забирает данные даже при исчерпанном бюджете',
    syncCalls().some(c => c.body.mode === undefined)]);

  // ---- 7. данные не теряются: после ручного обновления очередь пуста ----
  results.push(['после ручного обновления ничего не висит', w.POS_API.pendingCount() === 0]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
