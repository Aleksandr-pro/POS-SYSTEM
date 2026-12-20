/**
 * Таблица склада точки (Точки продаж → Склад) показывает те же четыре числа,
 * что и отчёт «Склад»: остаток вчера, поставка, продано, конец дня.
 *
 * Зачем: владелец выравнивает остатки именно здесь (нажимает «Остаток» и правит),
 * и раньше приходилось держать в голове цифры из другого раздела.
 *
 * Проверяем не строки исходника, а то, что реально нарисовано: заголовки колонок
 * и числа в ячейках для известного журнала движений.
 *
 * Запуск: cd app && node test/stock-period-columns.js
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('\n=== Склад точки: остаток вчера / поставка / продано / конец дня ===');
  const now = Date.now();
  const H = 3600000;

  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Маленькие', price: 1200, pointIds: ['p1'], createdAt: 1 }],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    // вчера остаток был 40 → упал до 35; сегодня +10 поставка, две продажи (−3 и −1) → 41
    stock: [{
      id: 'st1', pointId: 'p1', productId: 'pr1', qty: 41, baseQty: 40, updatedAt: now,
      history: [
        { at: now - 1 * H, delta: -1, qtyAfter: 41, kind: 'sale', note: 'Продажа' },
        { at: now - 3 * H, delta: -3, qtyAfter: 42, kind: 'sale', note: 'Продажа' },
        { at: now - 6 * H, delta: 10, qtyAfter: 45, kind: 'supply', note: 'Поставка' },
        { at: now - 40 * H, delta: -5, qtyAfter: 35, kind: 'sale', note: 'Вчерашняя продажа' }
      ]
    }],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };

  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/points', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = function () {};
    }
  });
  const w = dom.window;
  await wait(1800);

  const admin = w.DB.users[0];
  const box = w.document.createElement('div');
  w.document.body.appendChild(box);
  w.renderStockTable(box, { user: admin, pointId: 'p1', showPointSelect: true, ctx: { navigate() {}, rerender() {} } });
  await wait(120);

  const table = box.querySelector('#stockTable');
  ok('таблица остатков отрисована', !!table);
  if (!table) { console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ==='); process.exit(1); }

  const heads = Array.from(table.querySelectorAll('thead th')).map(th => String(th.textContent || '').trim());
  ok('колонка «Остаток вчера»', heads.indexOf('Остаток вчера') !== -1, heads.join(' | '));
  ok('колонка «Поставка»', heads.indexOf('Поставка') !== -1);
  ok('колонка «Продано»', heads.indexOf('Продано') !== -1);
  ok('колонка «Конец дня»', heads.indexOf('Конец дня') !== -1);
  // По просьбе владельца графы «Остаток» больше нет: то же число стоит в «Конец дня»,
  // две одинаковые цифры под разными названиями путали. «Остаток вчера» остался.
  ok('графы «Остаток» больше нет', heads.indexOf('Остаток') === -1, heads.join(' | '));
  ok('первой числовой колонкой идёт «Остаток вчера»', heads[1] === 'Остаток вчера', heads[1]);

  const cells = Array.from(table.querySelectorAll('tbody tr:first-child td')).map(td => String(td.textContent || '').replace(/\u00a0/g, ' ').trim());
  ok('остаток вчера — 35', /^35/.test(cells[1] || ''), cells[1]);
  ok('поставка сегодня — +10', cells[2] === '+10', cells[2]);
  ok('продано сегодня — −4', cells[3] === '−4', cells[3]);
  ok('конец дня — 41 (текущий остаток)', /^41/.test(cells[4] || ''), cells[4]);

  /* ---------- на телефоне (<=760px) эти колонки не должны пропадать ----------
     Владелец чаще всего правит остаток с телефона: если колонку прятать классом
     hide-sm, он её просто не увидит. Таблица лежит в .table-wrap и прокручивается. */
  const hidesOnPhone = th => th.classList.contains('hide-sm');
  const hiddenHeads = Array.from(table.querySelectorAll('thead th')).filter(hidesOnPhone)
    .map(th => String(th.textContent || '').trim());
  const wanted = ['Остаток вчера', 'Поставка', 'Продано', 'Конец дня'];
  ok('на телефоне видны все четыре колонки', wanted.every(h => hiddenHeads.indexOf(h) === -1),
    'скрыты: ' + (hiddenHeads.join(', ') || 'ничего'));
  ok('размерные ячейки этих колонок тоже не скрываются',
    !Array.from(table.querySelectorAll('tbody tr:first-child td')).slice(1, 5).some(td => td.classList.contains('hide-sm')));
  ok('таблица прокручивается по горизонтали, а не обрезается', !!box.querySelector('.table-wrap'));

  /* ---------- за период подписи меняются, числа считаются по журналу ---------- */
  const periodSel = box.querySelector('#stockSalesPeriod');
  ok('есть выбор периода', !!periodSel);
  if (periodSel) {
    periodSel.value = 'month';
    periodSel.dispatchEvent(new w.Event('change'));
    await wait(300);
    const box2 = w.document.createElement('div');
    w.document.body.appendChild(box2);
    w.renderStockTable(box2, { user: admin, pointId: 'p1', showPointSelect: true, ctx: { navigate() {}, rerender() {} } });
    await wait(120);
    const heads2 = Array.from(box2.querySelectorAll('#stockTable thead th')).map(th => String(th.textContent || '').trim());
    ok('за период: «Остаток на начало»', heads2.indexOf('Остаток на начало') !== -1, heads2.join(' | '));
    ok('за период: «Остаток на конец»', heads2.indexOf('Остаток на конец') !== -1);
    const cells2 = Array.from(box2.querySelectorAll('#stockTable tbody tr:first-child td')).map(td => String(td.textContent || '').replace(/\u00a0/g, ' ').trim());
    ok('за месяц остаток на начало — 40 (до вчерашней продажи)', /^40/.test(cells2[1] || ''), cells2[1]);
    ok('за месяц продано — 9 (5 + 3 + 1)', cells2[3] === '−9', cells2[3]);
    ok('за месяц остаток на конец — 41', /^41/.test(cells2[4] || ''), cells2[4]);
  }

  /* ---------- продавцу править остаток по-прежнему нельзя ---------- */
  const seller = { id: 'u_1', role: 'seller', fullName: 'Гүлнар', pointIds: ['p1'] };
  const box3 = w.document.createElement('div');
  w.document.body.appendChild(box3);
  w.DB.users.push(seller);
  w.renderStockTable(box3, { user: seller, pointId: 'p1', showPointSelect: false, ctx: { navigate() {}, rerender() {} } });
  await wait(120);
  ok('у продавца остаток не редактируется',
    !box3.querySelector('[data-edit]') && !box3.querySelector('[data-step]'));

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
