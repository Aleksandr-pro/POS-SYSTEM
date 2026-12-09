/**
 * Почему склад «уползал вниз» и как это закрыто.
 *
 * 1. Повторное «Исправить» списывало ещё раз: у записи сверки был ключ с
 *    текущим временем, поэтому каждая сверка выглядела новой. Теперь ключ —
 *    «товар + день»: за день по товару сверка правит один раз.
 * 2. Слияние двух устройств считало одни и те же движения дважды, когда одно
 *    уже свернуло старый журнал в baseQty. Теперь у базы есть граница baseAt.
 * 3. Одна продажа = одно списание, сколько бы раз её ни применили.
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
    products: [{ id: 'pr1', name: 'Ниндзя', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr1', qty: 6, baseQty: 6, history: [], updatedAt: Date.now() }
    ],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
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

  const results = [];
  const row = () => w.stockRow('p1', 'pr1');

  // --- 1. одна продажа = одно списание ---
  const sale = { id: 's1', code: 'C1', pointId: 'p1', total: 500, createdAt: Date.now(), updatedAt: Date.now(),
    items: [{ productId: 'pr1', name: 'Ниндзя', qty: 1, price: 500 }] };
  w.DB.sales.push(sale);      // продажа в базе есть, списание у неё одно
  w.saveDB();
  w.stockApply('p1', 'pr1', -1, { kind: 'sale', saleId: 's1', by: 'Владелец' });
  w.stockApply('p1', 'pr1', -1, { kind: 'sale', saleId: 's1', by: 'Владелец' });
  results.push(['повторное применение той же продажи не списывает дважды', row().qty === 5]);

  // --- 2. повторная сверка за день не списывает снова ---
  // продажа есть, а движения склада нет — ровно тот случай со скриншота
  w.DB.sales.push({ id: 's2', code: 'C2', pointId: 'p1', total: 500, createdAt: Date.now(), updatedAt: Date.now(),
    items: [{ productId: 'pr1', name: 'Ниндзя', qty: 1, price: 500 }] });
  w.saveDB();
  const before = row().qty;
  w.stockRepair({ pointId: 'p1' }, { fullName: 'Владелец' });
  const afterFirst = row().qty;
  w.stockRepair({ pointId: 'p1' }, { fullName: 'Владелец' });
  const afterSecond = row().qty;
  results.push(['сверка дописывает недостающее списание', afterFirst === before - 1, 'было ' + before + ', стало ' + afterFirst]);
  results.push(['повторная сверка за тот же день не списывает снова', afterSecond === afterFirst, 'после второй: ' + afterSecond]);

  // --- 3. слияние двух устройств не считает движения дважды ---
  const now = Date.now();
  const history = [];
  for (let i = 0; i < 5; i++) history.push({ at: now - (5 - i) * 1000, delta: -1, kind: 'sale', saleId: 'x' + i });
  // устройство A: журнал уже свёрнут в baseQty (граница baseAt)
  // устройство A свернуло в baseQty три старых движения (граница baseAt)
  const trimmed = {
    id: 'st9', pointId: 'p2', productId: 'pr2', qty: 95, baseQty: 97, baseAt: now - 3000,
    history: history.filter(h => h.at > now - 3000), updatedAt: now
  };
  // устройство B: тот же журнал целиком
  const full = { id: 'st9', pointId: 'p2', productId: 'pr2', qty: 95, baseQty: 100,
    history: history.slice(), updatedAt: now };
  const merged1 = w.mergeStockRows(trimmed, full);
  const merged2 = w.mergeStockRows(full, trimmed);
  results.push(['слияние не удваивает списания (A+B)', merged1.qty === 95, 'получилось ' + merged1.qty]);
  results.push(['результат не зависит от порядка слияния', merged2.qty === merged1.qty]);
  results.push(['в объединённом журнале нет повторов', new Set(merged1.history.map(h => h.saleId)).size === merged1.history.length]);

  // --- 4. слияние двух устройств с разными правками остатка ---
  const left = { id: 'st9', pointId: 'p2', productId: 'pr2', qty: 8, baseQty: 10, history: [{ at: now - 1000, delta: -2, kind: 'sale', saleId: 'a1' }], updatedAt: now };
  const right = { id: 'st9', pointId: 'p2', productId: 'pr2', qty: 7, baseQty: 10, history: [{ at: now - 500, delta: -3, kind: 'sale', saleId: 'b1' }], updatedAt: now + 1 };
  const merged3 = w.mergeStockRows(left, right);
  results.push(['правки обоих устройств учитываются', merged3.qty === 5, 'получилось ' + merged3.qty]);

  let bad = 0;
  results.forEach(([n, c, extra]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? ' — ' + extra : '')); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
