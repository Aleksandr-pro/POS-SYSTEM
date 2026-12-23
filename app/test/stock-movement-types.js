/**
 * Типы движений на складе: поставка / корректировка / продано / списано.
 *
 * Жалоба владельца (22.12.2026): «Я сделала поставку 1 шт, он мне пишет +3»,
 * и в той же строке «−1». Причина была в том, что таблица делила движения
 * по знаку: любая правка вверх попадала в «Поставку», вниз — в «Продано».
 *
 * Здесь проверяем по-настоящему отрисованную таблицу на известном журнале:
 *   1) поставка 1 шт и ручная правка +2 не слипаются в «Поставка +3»;
 *   2) правка видна как «Корректировка»;
 *   3) возвратов больше, чем продаж — «Продано» не показывает минус;
 *   4) старые записи без kind разбираются по подписи;
 *   5) кнопки «Списать» в интерфейсе нет (владелец попросил убрать),
 *      но уже записанные списания по-прежнему видны и не считаются продажей.
 *
 * Запуск: cd app && node test/stock-movement-types.js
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
  console.log('\n=== Склад: поставка, корректировка, продано, списано — разные колонки ===');
  const now = Date.now();
  const H = 3600000;

  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Браслет из страз', price: 2500, pointIds: ['p1'], createdAt: 1 },
      { id: 'pr2', name: 'Гипс', price: 2000, pointIds: ['p1'], createdAt: 1 },
      { id: 'pr3', name: 'Шкатулка', price: 2000, pointIds: ['p1'], createdAt: 1 },
      { id: 'pr4', name: 'Кулон', price: 1800, pointIds: ['p1'], createdAt: 1 }
    ],
    sales: [],
    // документ поставки: отчёт склада берёт приход из документов, а не из журнала
    supplies: [{
      id: 'sp1', code: 'П1', pointId: 'p1', pointName: 'Керуен',
      items: [{ productId: 'pr1', name: 'Браслет из страз', qty: 1, cost: 0, sum: 0 }],
      totalQty: 1, userId: 'u_a', userName: 'Владелец',
      createdAt: now - 1.5 * H, updatedAt: now - 1.5 * H
    }],
    saleChanges: [], expenses: [], time: [], stockChecks: [],
    stock: [
      // вчера −1 (продали без прихода), сегодня поставка 1 шт и ручная правка +2 → 2 шт
      {
        id: 'st1', pointId: 'p1', productId: 'pr1', qty: 2, baseQty: 0, updatedAt: now,
        history: [
          { at: now - 1 * H, delta: 2, qtyAfter: 2, kind: 'manual', note: 'Корректировка остатка', by: 'Владелец' },
          { at: now - 2 * H, delta: 1, qtyAfter: 0, kind: 'supply', note: 'Поставка П1', by: 'Владелец' },
          { at: now - 40 * H, delta: -1, qtyAfter: -1, kind: 'sale', note: 'Продажа #AAA', by: 'Гүлнар' }
        ]
      },
      // продали 2, вернули 1 → «Продано» −1, без минуса в ячейке
      {
        id: 'st2', pointId: 'p1', productId: 'pr2', qty: 4, baseQty: 0, updatedAt: now,
        history: [
          { at: now - 1 * H, delta: 1, qtyAfter: 4, kind: 'sale-cancel', note: 'Отмена продажи #BBB', by: 'Владелец' },
          { at: now - 2 * H, delta: -2, qtyAfter: 3, kind: 'sale', note: 'Продажа #BBB', by: 'Гүлнар' }
        ]
      },
      // возвратов больше, чем продаж: продали 1, вернули 2 → net продано −1
      {
        id: 'st3', pointId: 'p1', productId: 'pr3', qty: 6, baseQty: 0, updatedAt: now,
        history: [
          { at: now - 1 * H, delta: 2, qtyAfter: 6, kind: 'sale-cancel', note: 'Отмена продажи #CCC', by: 'Владелец' },
          { at: now - 2 * H, delta: -1, qtyAfter: 4, kind: 'sale', note: 'Продажа #CCC', by: 'Гүлнар' }
        ]
      },
      // старое списание (до 3.6.55 кнопка была): должно читаться, но не считаться продажей
      {
        id: 'st4', pointId: 'p1', productId: 'pr4', qty: 3, baseQty: 0, updatedAt: now,
        history: [
          { at: now - 1 * H, delta: -1, qtyAfter: 3, kind: 'writeoff', note: 'Списание: брак', by: 'Владелец' },
          { at: now - 40 * H, delta: 4, qtyAfter: 4, kind: 'manual', note: 'Корректировка остатка', by: 'Владелец' }
        ]
      }
    ],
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
  const ctx = { navigate() {}, rerender() {} };

  function renderTable() {
    const box = w.document.createElement('div');
    w.document.body.appendChild(box);
    w.renderStockTable(box, { user: admin, pointId: 'p1', showPointSelect: true, ctx: ctx });
    return box;
  }
  function headers(box) {
    return Array.from(box.querySelectorAll('#stockTable thead th')).map(th => String(th.textContent || '').trim());
  }
  function rowBy(box, name) {
    return Array.from(box.querySelectorAll('#stockTable tbody tr')).find(tr => String(tr.textContent || '').indexOf(name) !== -1);
  }
  function cell(box, name, head) {
    const idx = headers(box).indexOf(head);
    const tr = rowBy(box, name);
    if (idx === -1 || !tr) return null;
    const td = tr.querySelectorAll('td')[idx];
    return td ? String(td.textContent || '').replace(/\u00a0/g, ' ').trim() : null;
  }

  const box = renderTable();
  await wait(120);

  const heads = headers(box);
  ok('таблица отрисована с колонками движений', heads.indexOf('Поставка') !== -1 && heads.indexOf('Продано') !== -1, heads.join(' | '));
  ok('появилась колонка «Корректировка» (есть ручная правка)', heads.indexOf('Корректировка') !== -1, heads.join(' | '));

  ok('«Остаток вчера» — минус показывается как есть', /^-1/.test(cell(box, 'Браслет', 'Остаток вчера') || ''), cell(box, 'Браслет', 'Остаток вчера'));
  ok('«Поставка» = +1 (реальная поставка, а не +3)', cell(box, 'Браслет', 'Поставка') === '+1', cell(box, 'Браслет', 'Поставка'));
  ok('«Корректировка» = +2 (ручная правка)', cell(box, 'Браслет', 'Корректировка') === '+2', cell(box, 'Браслет', 'Корректировка'));
  ok('«Продано» = 0 (правка не считается продажей)', cell(box, 'Браслет', 'Продано') === '0', cell(box, 'Браслет', 'Продано'));
  ok('«Конец дня» = 2', /^2/.test(cell(box, 'Браслет', 'Конец дня') || ''), cell(box, 'Браслет', 'Конец дня'));

  ok('возврат вычитается из «Продано»: −1 вместо −2', cell(box, 'Гипс', 'Продано') === '−1', cell(box, 'Гипс', 'Продано'));
  ok('возвратов больше, чем продаж — плюс, а не двойной минус', cell(box, 'Шкатулка', 'Продано') === '+1', cell(box, 'Шкатулка', 'Продано'));

  /* ---------- кнопки «Списать» больше нет ---------- */
  ok('кнопки «Списать» в строке нет', !box.querySelector('[data-writeoff]'));
  ok('в таблице нет слова «Списать»', !/Списать/.test(String(box.textContent || '')));

  /* ---------- старые списания читаются, но продажей не считаются ---------- */
  ok('колонка «Списано» есть — в журнале есть списание', heads.indexOf('Списано') !== -1, heads.join(' | '));
  ok('«Списано» = −1', cell(box, 'Кулон', 'Списано') === '−1', cell(box, 'Кулон', 'Списано'));
  ok('«Продано» у кулона 0 (списание — не продажа)', cell(box, 'Кулон', 'Продано') === '0', cell(box, 'Кулон', 'Продано'));
  ok('«Конец дня» у кулона = 3', /^3/.test(cell(box, 'Кулон', 'Конец дня') || ''), cell(box, 'Кулон', 'Конец дня'));
  ok('функции списания в приложении больше нет', typeof w.writeoffStock === 'undefined');

  /* ---------- старые записи без kind ---------- */
  const legacy = [
    { at: now - 1 * H, delta: 5, qtyAfter: 5, note: 'Поставка П9' },
    { at: now - 2 * H, delta: 3, qtyAfter: 0, note: 'Пополнение' },
    { at: now - 3 * H, delta: -2, qtyAfter: -3, note: 'Списание: брак' }
  ];
  ok('старая запись «Поставка П9» → приход', w.stockMoveKind(legacy[0]) === 'supply');
  ok('старая запись «Пополнение» → корректировка', w.stockMoveKind(legacy[1]) === 'adjust');
  ok('старая запись «Списание: брак» → списание', w.stockMoveKind(legacy[2]) === 'writeoff');
  const mv = w.stockMovesBetween({ history: legacy }, 0, now);
  ok('разбор старого журнала: приход 5, корректировка 3, списано 2, продано 0',
    mv.supply === 5 && mv.adjust === 3 && mv.writeoff === 2 && mv.sold === 0, JSON.stringify(mv));

  /* ---------- отчёт по складу за день тоже знает про списание ---------- */
  const rep = w.stockPeriodReport('p1', w.dayKey(new Date(now)), w.dayKey(new Date(now)));
  ok('в отчёте есть флаг списаний', rep.hasWriteoff === true);
  const repRow = rep.rows.find(r => r.productId === 'pr4');
  ok('в отчёте «Списано» = 1', repRow && repRow.writeoff === 1, repRow && repRow.writeoff);
  ok('в отчёте остаток на конец = 3', repRow && repRow.end === 3, repRow && repRow.end);
  ok('в отчёте продано = 0 (списание не продажа)', repRow && repRow.sold === 0, repRow && repRow.sold);
  const repRow1 = rep.rows.find(r => r.productId === 'pr1');
  ok('в отчёте по браслету приход = 1 (из документа поставки)', repRow1 && repRow1.supply === 1,
    repRow1 && repRow1.supply);
  ok('в отчёте по браслету корректировка = 2, продано = 0, конец = 2',
    repRow1 && repRow1.adjust === 2 && repRow1.sold === 0 && repRow1.end === 2,
    repRow1 && JSON.stringify({ adjust: repRow1.adjust, sold: repRow1.sold, end: repRow1.end }));

  /* ---------- продавцу править нельзя ---------- */
  const seller = { id: 'u_1', role: 'seller', fullName: 'Гүлнар', pointIds: ['p1'] };
  w.DB.users.push(seller);
  const sellerBox = w.document.createElement('div');
  w.document.body.appendChild(sellerBox);
  w.renderStockTable(sellerBox, { user: seller, pointId: 'p1', showPointSelect: false, ctx: ctx });
  await wait(120);
  ok('у продавца нет правки остатка', !sellerBox.querySelector('[data-edit]') && !sellerBox.querySelector('[data-step]'));

  /* ---------- модалка «Изменить остаток» объясняет, что это корректировка ---------- */
  const box2 = renderTable();
  await wait(120);
  const editBtn = Array.from(box2.querySelectorAll('[data-edit]')).find(b => b.getAttribute('data-edit') === 'pr2');
  ok('кнопка «Изменить» есть у админа', !!editBtn);
  if (editBtn) {
    editBtn.dispatchEvent(new w.Event('click', { bubbles: true }));
    await wait(120);
    const modal = w.document.querySelector('.modal-overlay');
    const text = modal ? String(modal.textContent || '') : '';
    ok('в модалке сказано, что правка — корректировка, а не поставка', /корректировк/i.test(text), text.slice(0, 120));
    ok('в модалке нет кнопки «Списать»', !/Списать/.test(text));
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
