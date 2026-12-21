/**
 * Типы движений на складе: поставка / корректировка / продано / списано.
 *
 * Жалоба владельца (22.12.2026): «Я сделала поставку 1 шт, он мне пишет +3»,
 * и в той же строке «Продано: −1». Причина была в том, что таблица делила
 * движения по знаку: любая правка вверх попадала в «Поставку», вниз — в «Продано».
 * Плюс не было отдельного действия для брака — его проводили «продажей».
 *
 * Здесь проверяем по-настоящему отрисованную таблицу на известном журнале:
 *   1) поставка 1 шт и ручная правка +2 не слипаются в «Поставка +3»;
 *   2) правка видна как «Корректировка»;
 *   3) списание создаёт движение writeoff, уменьшает остаток и НЕ считается продажей;
 *   4) возвратов больше, чем продаж — «Продано» не показывает минус;
 *   5) старые записи без kind разбираются по подписи.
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
  console.log('\n=== Склад: поставка, корректировка, списание — разные колонки ===');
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
      { id: 'pr3', name: 'Шкатулка', price: 2000, pointIds: ['p1'], createdAt: 1 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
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

  let box = renderTable();
  await wait(120);

  let heads = headers(box);
  ok('таблица отрисована с колонками движений', heads.indexOf('Поставка') !== -1 && heads.indexOf('Продано') !== -1, heads.join(' | '));
  ok('появилась колонка «Корректировка» (есть ручная правка)', heads.indexOf('Корректировка') !== -1, heads.join(' | '));
  ok('колонки «Списано» пока нет — списаний не было', heads.indexOf('Списано') === -1);

  ok('«Остаток вчера» — минус показывается как есть', /^-1/.test(cell(box, 'Браслет', 'Остаток вчера') || ''), cell(box, 'Браслет', 'Остаток вчера'));
  ok('«Поставка» = +1 (реальная поставка, а не +3)', cell(box, 'Браслет', 'Поставка') === '+1', cell(box, 'Браслет', 'Поставка'));
  ok('«Корректировка» = +2 (ручная правка)', cell(box, 'Браслет', 'Корректировка') === '+2', cell(box, 'Браслет', 'Корректировка'));
  ok('«Продано» = 0 (правка не считается продажей)', cell(box, 'Браслет', 'Продано') === '0', cell(box, 'Браслет', 'Продано'));
  ok('«Конец дня» = 2', /^2/.test(cell(box, 'Браслет', 'Конец дня') || ''), cell(box, 'Браслет', 'Конец дня'));

  ok('возврат вычитается из «Продано»: −1 вместо −2', cell(box, 'Гипс', 'Продано') === '−1', cell(box, 'Гипс', 'Продано'));
  ok('возвратов больше, чем продаж — плюс, а не двойной минус', cell(box, 'Шкатулка', 'Продано') === '+1', cell(box, 'Шкатулка', 'Продано'));

  /* ---------- списание брака ---------- */
  const res = w.writeoffStock('p1', 'pr1', 1, 'Брак', admin);
  ok('списание применилось', res && res.ok && res.qty === 1, JSON.stringify(res));
  const row1 = w.stockRow('p1', 'pr1');
  ok('остаток уменьшился: 2 → 1', row1 && row1.qty === 1, row1 && row1.qty);
  const lastMove = (row1.history || []).find(h => h.kind === 'writeoff');
  ok('в журнале движение writeoff', !!lastMove, lastMove && lastMove.note);
  ok('подпись движения понятная', lastMove && /^Списание: брак/.test(lastMove.note), lastMove && lastMove.note);
  ok('тип движения распознаётся как «Списание»', w.stockMoveKind(lastMove) === 'writeoff');
  ok('продажи не затронуты', (w.DB.sales || []).length === 0);

  const bad = w.writeoffStock('p1', 'pr1', 0, 'Брак', admin);
  ok('нулевое списание отклоняется', bad && !!bad.error, JSON.stringify(bad));

  box = renderTable();
  await wait(120);
  heads = headers(box);
  ok('появилась колонка «Списано»', heads.indexOf('Списано') !== -1, heads.join(' | '));
  ok('«Списано» = −1', cell(box, 'Браслет', 'Списано') === '−1', cell(box, 'Браслет', 'Списано'));
  ok('«Продано» после списания всё ещё 0', cell(box, 'Браслет', 'Продано') === '0');
  ok('«Конец дня» = 1', /^1/.test(cell(box, 'Браслет', 'Конец дня') || ''), cell(box, 'Браслет', 'Конец дня'));
  ok('формула подсказана над таблицей', /Корректировка/.test(String(box.textContent || '')) && /Списано/.test(String(box.textContent || '')));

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
  const repRow = rep.rows.find(r => r.productId === 'pr1');
  ok('в отчёте «Списано» = 1', repRow && repRow.writeoff === 1, repRow && repRow.writeoff);
  ok('в отчёте остаток на конец = 1', repRow && repRow.end === 1, repRow && repRow.end);
  ok('в отчёте продано = 0 (списание не продажа)', repRow && repRow.sold === 0, repRow && repRow.sold);

  /* ---------- продавцу списывать нельзя ---------- */
  const seller = { id: 'u_1', role: 'seller', fullName: 'Гүлнар', pointIds: ['p1'] };
  w.DB.users.push(seller);
  const sellerBox = w.document.createElement('div');
  w.document.body.appendChild(sellerBox);
  w.renderStockTable(sellerBox, { user: seller, pointId: 'p1', showPointSelect: false, ctx: ctx });
  await wait(120);
  ok('у продавца нет кнопки «Списать»', !sellerBox.querySelector('[data-writeoff]'));
  ok('у продавца нет правки остатка', !sellerBox.querySelector('[data-edit]') && !sellerBox.querySelector('[data-step]'));

  /* ---------- модалка «Изменить остаток» объясняет, что это корректировка ---------- */
  box = renderTable();
  await wait(120);
  const editBtn = Array.from(box.querySelectorAll('[data-edit]')).find(b => b.getAttribute('data-edit') === 'pr2');
  ok('кнопка «Изменить» есть у админа', !!editBtn);
  if (editBtn) {
    editBtn.dispatchEvent(new w.Event('click', { bubbles: true }));
    await wait(120);
    const modal = w.document.querySelector('.modal-overlay');
    const text = modal ? String(modal.textContent || '') : '';
    ok('в модалке сказано, что правка — корректировка, а не поставка', /корректировк/i.test(text), text.slice(0, 120));
    ok('в модалке упомянуты «Поставка» и «Списать»', /Поставка/.test(text) && /Списать/.test(text));
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
