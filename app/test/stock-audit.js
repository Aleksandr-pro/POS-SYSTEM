/**
 * Сверка склада с кассой.
 *
 * Главная причина расхождений «продано 1, списано 0»: складской позиции на
 * точке не было, и списание молча пропускалось. Теперь позиция заводится,
 * поэтому новое расхождение появиться не может. Существующие данные при этом
 * не переписываются — их правит администратор кнопкой «Исправить».
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' }],
    points: [{ id: 'p1', name: 'Гипс • Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Значек', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/stock', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      window.matchMedia = window.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;
  await wait(1800);

  const results = [];

  // списание задним числом без складской позиции
  const before = w.DB.stock.length;
  const sale = { id: 's9', code: 'X9', pointId: 'p1', total: 500, createdAt: Date.now(), updatedAt: Date.now(),
    items: [{ productId: 'pr1', name: 'Значек', qty: 1, price: 500 }] };
  w.DB.sales.push(sale);
  w.saveDB();
  const ok = w.stockDeductAt('p1', 'pr1', 1, sale.createdAt, sale, { fullName: 'Владелец' });
  const row = (w.DB.stock || []).find(r => r.pointId === 'p1' && r.productId === 'pr1');
  results.push(['списание проходит даже без заведённой позиции', ok === true]);
  results.push(['позиция на складе заводится сама', w.DB.stock.length === before + 1 && !!row]);
  results.push(['в журнале появилось списание', !!row && Array.isArray(row.history) && row.history.length === 1 && row.history[0].delta === -1]);
  results.push(['остаток честный — минус одна единица', !!row && row.qty === -1]);
  results.push(['списание привязано к продаже', !!row && row.history[0].saleId === 's9']);
  results.push(['товар закреплён за точкой', !!(w.getProduct('pr1').pointIds || []).length]);

  // сумма движений совпадает с остатком — это и есть «сходится»
  const ledger = (row.history || []).reduce((sum, h) => sum + (Number(h.delta) || 0), 0);
  results.push(['итог движений совпадает с остатком', ledger === row.qty]);

  // страница склада: видно, по каким данным считается сверка, и есть кнопка обновления
  await wait(400);
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(800);
  // сверка считается и не падает на реальных данных
  const audit = w.stockAudit({ pointId: 'p1' });
  results.push(['сверка склада считается', !!audit && Array.isArray(audit.sold) && Array.isArray(audit.balance)]);
  results.push(['после правильного списания проданное совпадает со списанным', audit.sold.length === 0]);

  // в собранном приложении есть подпись источника данных и кнопка обновления
  const built = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
  results.push(['в сверке видно, по каким данным она считается', built.indexOf('данные на ') !== -1]);
  results.push(['есть кнопка «Обновить данные»', built.indexOf('stockRefresh') !== -1]);

  let bad = 0;
  results.forEach(([n, c, extra]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra && !c ? ' — ' + extra : '')); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
