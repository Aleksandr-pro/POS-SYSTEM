/**
 * Продавец не должен видеть «нет в наличии» при живом товаре:
 *  1. при открытии кассы и склада подтягиваются свежие остатки;
 *  2. подтяжка идёт только по складу/товарам/поставкам — без продаж;
 *  3. бейдж «не учтён» больше не вылезает из своей строки.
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
      { id: 'u_s', username: 'seller', fullName: 'Продавец', role: 'seller', pointIds: ['p1'], createdAt: 2 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Маленькие', price: 1200, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_s', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/cash', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;

  await wait(1600);

  const calls = [];
  w.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: path.split('?')[0], body: body });
    let payload;
    if (path.indexOf('/api/catalog-version') === 0) payload = { ok: true, v: '5' };
    else if (path.indexOf('/api/ping') === 0) payload = { ok: true, v: 10, d: 0, catalog: '5', collections: {} };
    else payload = { ok: true, cursor: 10, version: { v: 10, d: 0 }, accepted: {}, rejected: {}, written: 0, hasMore: false,
      changes: { stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 46, baseQty: 46, updatedAt: Date.now(), history: [] }] }, deletions: {} };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 't', autoSync: false, lastSync: 0, lastPullAt: Date.now() });

  const results = [];
  w.location.hash = '#/cash';
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(2000);

  const stockCall = calls.find(c => c.path === '/api/sync' && c.body && c.body.only);
  results.push(['касса сама забирает остатки', !!stockCall && stockCall.body.only.indexOf('stock') !== -1]);
  results.push(['и только нужное — без продаж', !!stockCall && stockCall.body.only.indexOf('sales') === -1]);
  results.push(['товары тоже в запросе, поставки — нет (экономим чтения)', !!stockCall &&
    stockCall.body.only.indexOf('products') !== -1 && stockCall.body.only.indexOf('supplies') === -1]);
  results.push(['остаток после обновления применён', w.eval("(DB.stock.find(r => r.productId === 'pr1') || {}).qty") === 46]);
  results.push(['в кассе доступно 46, а не ноль',
    w.eval("(typeof availableStock === 'function' ? availableStock('p1','pr1') : DB.stock.find(r => r.productId==='pr1').qty)") === 46]);

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');
  results.push(['«не учтён» больше не отдельным бейджем', built.indexOf("stock-qty-none") !== -1]);
  results.push(['ячейка количества не переносится', built.indexOf('td.qty-cell { white-space: nowrap') !== -1]);
  results.push(['обновление не чаще раза в 5 минут', built.indexOf('Date.now() - stockFreshAt < 300000') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
