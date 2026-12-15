/**
 * На странице склада точки — финансы как на панели, но по одной точке:
 * наличные, Kaspi QR, смешанные (и внутри них нал/QR), итоги, расходы, прибыль.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const mk = (id, total, payment, extra) => Object.assign({
    id: id, code: id, userId: 'u_a', userName: 'В', pointId: 'p1', total: total, payment: payment,
    createdAt: now - 3600000, updatedAt: now, items: [{ productId: 'pr1', name: 'Ф', qty: 1, price: total }]
  }, extra || {});
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'В', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [
      mk('s1', 10000, 'cash'),
      mk('s2', 20000, 'qr'),
      mk('s3', 5000, 'mixed', { cashAmount: 2000, qrAmount: 3000 }),
      mk('z1', 90000, 'cash', { pointId: 'p2' })
    ],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: now, history: [] }],
    supplies: [], saleChanges: [], expenses: [{ id: 'e1', pointId: 'p1', amount: 3000, createdAt: now - 3600000, updatedAt: now }],
    time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/stock', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1800);

  // расчёт по точке p1 (без продажи другой точки)
  const fin = w.summarize(now - 7200000, now, { pointId: 'p1' });
  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  const results = [
    ['оборот точки только по её чекам (35 000)', fin.revenue === 35000],
    ['наличные без смешанных (10 000)', fin.cashPure === 10000],
    ['Kaspi QR без смешанных (20 000)', fin.qrPure === 20000],
    ['смешанные (5 000)', fin.mixedTotal === 5000],
    ['в смешанных нал 2 000', fin.mixedCash === 2000],
    ['в смешанных QR 3 000', fin.mixedQr === 3000],
    ['итого наличными 12 000', fin.cashTotal === 12000],
    ['итого QR 23 000', fin.qrTotal === 23000],
    ['расходы точки 3 000', fin.expenses === 3000],
    ['прибыль 32 000', fin.profit === 32000],
    ['на странице есть блок «Финансы точки»', built.indexOf('Финансы точки') !== -1],
    ['есть разбивка смешанной оплаты', built.indexOf('нал \' + fmtMoney(fin.mixedCash)') !== -1],
    ['есть итоги нал и QR', built.indexOf('Итого наличными') !== -1 && built.indexOf('Итого Kaspi QR') !== -1],
    ['показана доля каждого вида оплаты', built.indexOf('Math.round(cashPure / fin.revenue * 100)') !== -1]
  ];

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\nОборот ' + w.fmtMoney(fin.revenue) + ' · нал ' + w.fmtMoney(fin.cashTotal) + ' · QR ' + w.fmtMoney(fin.qrTotal) + ' · смеш. ' + w.fmtMoney(fin.mixedTotal));
  console.log('=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
