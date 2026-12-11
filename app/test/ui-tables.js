/**
 * Три правки интерфейса:
 *  1. шапка таблиц не наезжает на первую строку (не «прилипает» к верху страницы);
 *  2. в «Времени» — только те, кто в этот день был на работе;
 *  3. на складе у каждой точки есть свои продажи с выбором периода.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const today = new Date();
  const key = today.getFullYear() + '-' + (today.getMonth() + 1) + '-' + today.getDate();
  const users = [
    { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' },
    { id: 'u_1', username: 's1', fullName: 'Айгуль Продавец', role: 'seller', pointIds: ['p1'], createdAt: 2 },
    { id: 'u_2', username: 's2', fullName: 'Гүлнар Продавец', role: 'seller', pointIds: ['p2'], createdAt: 3 },
    { id: 'u_3', username: 's3', fullName: 'Свободный Сотрудник', role: 'seller', pointIds: ['p1'], createdAt: 4 }
  ];
  const db = {
    version: 1, users: users,
    points: [{ id: 'p1', name: 'Гипс • Керуен' }, { id: 'p2', name: 'Гипс • Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [
      { id: 's1', pointId: 'p1', total: 1500, createdAt: Date.now() - 3600000, updatedAt: Date.now(), items: [{ productId: 'pr1', qty: 2, price: 750 }] },
      { id: 's2', pointId: 'p2', total: 800, createdAt: Date.now() - 7200000, updatedAt: Date.now(), items: [{ productId: 'pr1', qty: 1, price: 800 }] }
    ],
    stock: [], supplies: [], saleChanges: [], expenses: [],
    time: [
      { id: 't1', userId: 'u_1', date: key, arriveAt: Date.now() - 5 * 3600000 },
      { id: 't2', userId: 'u_2', date: key, arriveAt: Date.now() - 4 * 3600000, leaveAt: Date.now() - 3600000 }
    ],
    stockChecks: [], settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/time', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      window.matchMedia = window.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;
  await wait(1900);

  const results = [];
  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f))
    .map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  // 1. шапка таблиц
  results.push(['шапка таблицы не прилипает к верху страницы (нет top: 68px)',
    built.indexOf('top: 68px; z-index: 3') === -1]);
  results.push(['шапка остаётся липкой внутри своей прокрутки',
    /\.tbl thead th[\s\S]{0,400}?position: sticky; top: 0; z-index: 2;/.test(built)]);

  // 2. «Время» — только те, кто был на работе
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(900);
  const body = String((w.document.querySelector('#app') || w.document.body).textContent || '');
  results.push(['в табеле видно тех, кто был в смене', body.indexOf('Айгуль') !== -1 && body.indexOf('Гүлнар') !== -1]);
  results.push(['сотрудники без смены в списке не висят', body.indexOf('Свободный Сотрудник') === -1]);

  // 3. продажи на точке
  results.push(['на складе есть подраздел «Продажи на точке»', built.indexOf('Продажи на точке') !== -1]);
  results.push(['у продаж точки есть выбор периода', built.indexOf('stockSalesPeriod') !== -1]);
  results.push(['есть выбор дня, месяца и года',
    built.indexOf('>День<') !== -1 && built.indexOf('>Месяц<') !== -1 && built.indexOf('>Год<') !== -1]);
  results.push(['по умолчанию открыт текущий день',
    built.indexOf("pageState.salesPeriod || 'day'") !== -1 && built.indexOf('stockSalesDay') !== -1]);
  results.push(['месяц и год тоже выбираются', built.indexOf('stockSalesMonth') !== -1 && built.indexOf('stockSalesYear') !== -1]);

  results.push(['у продаж точки есть способ оплаты', built.indexOf('paymentLabel(x.payment)') !== -1]);
  results.push(['чек можно открыть из склада', built.indexOf('data-stock-receipt') !== -1 && built.indexOf('openImageViewer(sale.receipt') !== -1]);
  results.push(['складские числа считаются за выбранный период',
    built.indexOf("Продано · ' + esc(salesLabel)") !== -1 && built.indexOf("Поставки · ' + esc(salesLabel)") !== -1]);
  results.push(['поставки берутся из выбранного периода',
    built.indexOf('suppliesBetween(salesFromDate, salesToDate') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
