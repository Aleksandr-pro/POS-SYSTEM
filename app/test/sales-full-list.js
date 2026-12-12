/** Списки продаж показывают ВСЕ продажи периода, без обрезки. */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const sales = [];
  for (let i = 1; i <= 25; i++) {
    sales.push({ id: 's' + i, code: 'K' + i, userId: 'u_a', userName: 'Владелец', pointId: 'p1',
      total: 100 * i, payment: 'cash', createdAt: now - i * 60000, updatedAt: now,
      items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 100 * i }] });
  }
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: sales,
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: 1, history: [] }],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const vc = new VirtualConsole(); vc.on('jsdomError', e => console.log('ERR:', e && e.message));
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/dashboard', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1800);

  const rowsOnDashboard = w.document.querySelectorAll('[data-receipt], tbody tr').length;
  const codes = String(w.document.body.textContent || '');

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  const results = [
    ['на панели нет обрезки «первые 7»', built.indexOf('sort(function (a, b) { return b.createdAt - a.createdAt; }).slice(0, 7)') === -1],
    ['на складе нет обрезки «первые 40»', built.indexOf('pointSales.slice(0, 40)') === -1],
    ['в кассе нет обрезки «первые 12»', built.indexOf('list.slice(0, 12)') === -1],
    ['в расчёте периода все 25 продаж', w.summarize(now - 7200000, now, {}).sales.length === 25],
    ['список строится по всем, а не по числу', built.indexOf('stats.sales.slice().sort(function (a, b) { return b.createdAt - a.createdAt; });') !== -1],
    ['подпись «показаны последние 40» убрана', built.indexOf('Показаны последние 40 чеков') === -1],
    ['длинные списки прокручиваются внутри карточки', built.indexOf('.card-body .table-wrap { max-height: 70vh; }') !== -1]
  ];

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\nстрок в списке: ' + rowsOnDashboard + ' · текста: ' + String(w.document.body.textContent||'').length);
  console.log('=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
