/**
 * Лимит D1 больше не должен сгорать к вечеру:
 * склад меняется от каждой продажи, поэтому он НЕ двигает версию справочников
 * и не запускает волну перечитываний на всех устройствах.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'В', role: 'admin', createdAt: 1 }],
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
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1600);

  const results = [];
  const worker = fs.readFileSync(__dirname + '/../cloudflare/worker.js', 'utf8');
  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  results.push(['склад не двигает версию на сервере', !/CATALOG_SET = \[[^\]]*'stock'/.test(worker)]);
  results.push(['поставки версию двигают', /CATALOG_SET = \[[^\]]*'supplies'/.test(worker)]);

  const before = w.POS_API.catalogSignature();
  w.eval("DB.stock.push({ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 5, baseQty: 5, updatedAt: Date.now(), history: [] })");
  results.push(['продажа/приход склада не меняет отпечаток', w.POS_API.catalogSignature() === before]);
  w.eval("DB.supplies.push({ id: 'sup1', pointId: 'p1', createdAt: Date.now(), updatedAt: Date.now(), qty: 5 })");
  results.push(['поставка отпечаток меняет', w.POS_API.catalogSignature() !== before]);

  results.push(['сторож справочников — раз в минуту', built.indexOf('Number(interval) > 0 ? Number(interval) : 60000') !== -1]);
  results.push(['обновление при открытии — раз в 5 минут', built.indexOf('Date.now() - stockFreshAt < 300000') !== -1]);
  results.push(['при открытии тянем только склад и товары', built.indexOf("only: ['stock', 'products'], pull: true") !== -1]);
  results.push(['безопасный предел чтений на месте', built.indexOf('READ_HARD_LIMIT') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
