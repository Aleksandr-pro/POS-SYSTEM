/**
 * Выручка считается по факту, без преувеличения:
 *  - отменённые продажи не входят;
 *  - дубли по id не удваивают сумму;
 *  - способы оплаты в сумме дают ровно выручку;
 *  - история (заглушки) не складывается с реальными чеками дня.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const mk = (id, total, payment, extra) => Object.assign({
    id: id, code: id.toUpperCase(), userId: 'u_a', userName: 'Владелец', pointId: 'p1',
    total: total, payment: payment, createdAt: now - 3600000, updatedAt: now - 3600000,
    items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: total }]
  }, extra || {});
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [
      mk('s1', 15000, 'cash'),
      mk('s2', 20000, 'qr'),
      mk('s3', 1000, 'mixed', { cashAmount: 400, qrAmount: 600 }),
      mk('s4', 5000, 'cash', { cancelled: true }),
      mk('s5', 700, 'cash', { historyImport: true, items: [] }),
      mk('s6', 900, 'cash', { historyImport: true, items: [], createdAt: now - 26 * 3600000 })
    ],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: 1, history: [] }],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/dashboard', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1800);

  const from = now - 30 * 3600000, to = now;
  const audit = w.revenueAudit(from, to, {});
  const summary = w.summarize(from, to, {});

  const results = [
    ['выручка = живые чеки + история давних дней (36 900)', audit.total === 36900],
    ['отменённая продажа не входит', audit.cancelled === 1 && audit.total === w.summarize(from, to, {}).revenue],
    ['итог на экране совпадает с расчётом', audit.shownMatches && audit.diff === 0],
    ['способы оплаты в сумме дают выручку', audit.methodsMatch && audit.methodsSum === 36900],
    ['налог: нал + QR разложены верно', audit.byMethod.cash === 15900 && audit.byMethod.qr === 20000 && audit.byMethod.mixed === 1000],
    ['заглушка за день с чеками не считается дважды', audit.skippedStubs === 1],
    ['история давнего дня учтена один раз', audit.history === 1 && audit.historySum === 900],
    ['дублей по id нет', audit.duplicates === 0],
    ['средний чек — по учтённым чекам', Math.abs(audit.averageCheck - 36900 / 4) < 0.01],
    ['продаж в итоге — 4 (без отменённой и без дубля-заглушки)', summary.salesCount === 4],
    ['итог панели не преувеличен', summary.revenue === 36900]
  ];

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\nВыручка: ' + w.fmtMoney(audit.total) + ' · чеков: ' + audit.checks +
    ' · отменено: ' + audit.cancelled + ' · история: ' + audit.history + ' · сверка с панелью: ' + (audit.shownMatches ? 'совпадает' : 'РАСХОЖДЕНИЕ ' + audit.diff));
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
