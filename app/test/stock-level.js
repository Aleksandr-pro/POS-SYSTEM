/**
 * «Склад шалит: непонятно, как менять количество, остатки и наличие».
 *
 * Что было не так (найдено по коду, каждое — проверка ниже):
 *   1. «Убрать из учёта» удаляло строку только на устройстве: отметки удаления
 *      не было, и после синхронизации сервер присылал остаток обратно —
 *      «убрал, а он вернулся».
 *   2. Нулевой остаток у НЕ учтённого товара не создавал строку: админ вводил
 *      «0», видел «Остаток: 0 шт», а товар продолжал продаваться без
 *      ограничения (в кассе «не учтён» = продаётся сколько угодно).
 *   3. Править остатки могла только роль admin, хотя dev по правам выше;
 *      продавцу при этом было не написано, что он смотрит «только просмотр».
 *   4. Выровнять склад «одним движением» было негде: приходилось открывать
 *      каждый товар по очереди.
 *
 * Теперь: правка понятна и подписана, «0» — это «нет в наличии», а «Пересчёт»
 * (инвентаризация) вписывает фактические количества и раскладывает разницу
 * в журнал движений одной пачкой.
 *
 * Запуск: cd app && node test/stock-level.js
 */
const fs = require('fs');
const path = require('path');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  console.error('Нужен jsdom: PUPPETEER_SKIP_DOWNLOAD=1 npm i --no-save jsdom');
  process.exit(2);
}

const distPath = path.join(__dirname, '..', 'dist', 'index.html');
if (!fs.existsSync(distPath)) {
  console.error('Нет сборки: cd app && python3 build.py');
  process.exit(2);
}
const html = fs.readFileSync(distPath, 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

function baseDB(role, userId) {
  const now = Date.now();
  return {
    version: 1,
    users: [
      { id: 'u_owner', username: 'owner', fullName: 'Владелец', role: 'admin', pointIds: ['p1'], createdAt: 1, passHash: 'x' },
      { id: 'u_dev', username: 'dev', fullName: 'Разработчик', role: 'dev', pointIds: ['p1'], createdAt: 1, passHash: 'x' },
      { id: 'u_s', username: 'alina', fullName: 'Алина', role: 'seller', pointIds: ['p1'], createdAt: 1, passHash: 'x' }
    ],
    points: [{ id: 'p1', name: 'Гипс • Керуен', createdAt: 1 }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Ниндзя', price: 500, pointIds: ['p1'], categoryId: 'c1', createdAt: 1 },
      { id: 'pr2', name: 'Бантик', price: 700, pointIds: ['p1'], categoryId: 'c1', createdAt: 1 },
      { id: 'pr3', name: 'Заколка', price: 300, pointIds: ['p1'], categoryId: 'c1', createdAt: 1 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr1', qty: 6, baseQty: 6, history: [], updatedAt: now }
    ],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: userId, at: now, pointId: 'p1' }
  };
}

async function boot(db, hash) {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + (hash || '#/dashboard'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = function () {};
    }
  });
  await wait(1800);
  return dom;
}

(async () => {
  console.log('\n=== Склад: понятное изменение остатков и пересчёт ===');

  /* ================= 1. правила склада (без UI) ================= */
  const dom = await boot(baseDB('admin', 'u_owner'), '#/stock');
  const w = dom.window;
  const row = (pid) => (typeof w.stockRow === 'function' ? w.stockRow('p1', pid) : null);
  const actor = w.getUser('u_owner');
  // безопасные обёртки: на старом коде функций нет — проверки падают по одной,
  // а не валят весь тест первой же строкой
  const call = (name, ...args) => (typeof w[name] === 'function' ? w[name].apply(w, args) : undefined);
  const canManageStock = (u) => call('canManageStock', u) === true;
  const trackStock = (pid, qty, note) => call('trackStock', 'p1', pid, qty, note, actor);
  const setStockQty = (pid, qty, note) => call('setStockQty', 'p1', pid, qty, note, actor);
  const stockRecount = (entries) => call('stockRecount', 'p1', entries, actor) || {};
  const balanceDiff = (r) => (typeof w.stockBalanceDiff === 'function' ? w.stockBalanceDiff(r) : NaN);

  ok('canManageStock: администратор — да', canManageStock(w.getUser('u_owner')));
  ok('canManageStock: разработчик — да (раньше не мог править остатки)', canManageStock(w.getUser('u_dev')));
  ok('canManageStock: продавец — нет', call('canManageStock', w.getUser('u_s')) === false);

  /* --- 1.1 «убрать из учёта» ставит отметку удаления --- */
  const untracked = call('untrackStock', 'p1', 'pr1');
  const pending = (w.POS_API && w.POS_API.pendingDetails) ? w.POS_API.pendingDetails() : {};
  ok('«Убрать из учёта» убирает строку', untracked === true && row('pr1') === null);
  ok('и ставит отметку удаления для сервера (иначе остаток возвращался)',
    Number(pending['удаления:stock'] || 0) >= 1, 'удаления:stock = ' + (pending['удаления:stock'] || 0));

  /* --- 1.2 нулевой остаток = «нет в наличии», а не «не учитывается» --- */
  const zeroRow = trackStock('pr2', 0, 'Пересчёт');
  const zero = row('pr2');
  ok('товар можно взять на учёт с нулём', !!zero && zero.qty === 0, 'qty = ' + (zero ? zero.qty : 'нет строки'));
  ok('нулевой остаток попадает в историю', !!zero && zero.history.length === 1 && zero.history[0].delta === 0,
    zero ? 'записей: ' + zero.history.length : '');
  ok('журнал сходится с остатком (0)', balanceDiff(zero) === 0, 'расхождение: ' + balanceDiff(zero));
  ok('и это уже учтённый товар, а не «пусто»', !!zeroRow && zeroRow.error === undefined);

  /* --- 1.3 правка вниз до нуля --- */
  setStockQty('pr2', 5, 'Поставка');
  setStockQty('pr2', 0, 'Продали всё');
  ok('остаток можно довести до нуля', !!row('pr2') && row('pr2').qty === 0, 'qty = ' + (row('pr2') ? row('pr2').qty : '—'));
  ok('история показывает движение вниз', !!row('pr2') && row('pr2').history[0].delta === -5,
    row('pr2') ? 'delta = ' + row('pr2').history[0].delta : 'истории нет');

  /* --- 1.4 пересчёт (инвентаризация) --- */
  trackStock('pr1', 6, 'Взято на учёт');
  const rec = stockRecount([
    { productId: 'pr1', qty: '4' },   // было 6 → станет 4 (списать 2)
    { productId: 'pr2', qty: '3' },   // было 0 → станет 3 (прибавить 3)
    { productId: 'pr3', qty: '2' },   // не учитывался → взять на учёт с 2
    { productId: 'pr1', qty: '' }     // пустое поле — не трогаем (дубль товара)
  ], actor);
  ok('пересчёт применил разницы', rec.changed === 3, 'позиций: ' + rec.changed);
  ok('пересчёт посчитал приход и списание', rec.plus === 5 && rec.minus === 2,
    '+' + rec.plus + ' / −' + rec.minus);
  ok('остаток стал фактическим (4)', !!row('pr1') && row('pr1').qty === 4, 'qty = ' + (row('pr1') ? row('pr1').qty : '—'));
  ok('нулевой товар тоже выровнен (3)', !!row('pr2') && row('pr2').qty === 3, 'qty = ' + (row('pr2') ? row('pr2').qty : '—'));
  ok('неучтённый товар взят на учёт (2)', !!row('pr3') && row('pr3').qty === 2, 'qty = ' + (row('pr3') ? row('pr3').qty : '—'));
  const recEntry = ((row('pr1') || {}).history || []).filter(h => h.kind === 'check' && h.note === 'Пересчёт склада')[0];
  ok('пересчёт виден в истории как «Пересчёт склада»', !!recEntry && recEntry.delta === -2,
    recEntry ? 'delta = ' + recEntry.delta : 'записи нет');
  ok('журнал сходится после пересчёта',
    balanceDiff(row('pr1')) === 0 && balanceDiff(row('pr2')) === 0 && balanceDiff(row('pr3')) === 0);

  const recAgain = stockRecount([
    { productId: 'pr1', qty: '4' },
    { productId: 'pr2', qty: '3' },
    { productId: 'pr3', qty: '2' }
  ]);
  ok('повторный пересчёт тех же чисел ничего не меняет', recAgain.changed === 0, 'позиций: ' + recAgain.changed);

  /* ================= 2. что видит администратор на странице «Склад» ================= */
  ok('на странице «Склад» есть карточка остатков', !!w.document.getElementById('stockQtyBox'));
  ok('в ней таблица остатков', !!w.document.querySelector('#stockQtyBox #stockTable'));
  const recountBtn = w.document.getElementById('stockPageRecount');
  ok('есть кнопка «Пересчёт»', !!recountBtn);
  const stepBtns = Array.prototype.slice.call(w.document.querySelectorAll('#stockQtyBox [data-step]'));
  ok('у строк есть кнопки «−1 / +1» с подписями',
    stepBtns.length >= 2 && stepBtns.some(b => b.textContent.indexOf('−1') !== -1) && stepBtns.some(b => b.textContent.indexOf('+1') !== -1));
  ok('и текстовая кнопка «Изменить»',
    Array.prototype.slice.call(w.document.querySelectorAll('#stockQtyBox [data-edit]')).some(b => b.textContent.indexOf('Изменить') !== -1));
  // Графы «Остаток» в таблице больше нет (дублировала «Конец дня»),
  // а «Остаток вчера» осталась.
  const stockHeads = Array.prototype.slice.call(w.document.querySelectorAll('#stockQtyBox #stockTable thead th'))
    .map(th => String(th.textContent || '').trim());
  ok('графы «Остаток» в таблице нет', stockHeads.indexOf('Остаток') === -1, stockHeads.join(' | '));
  ok('графа «Остаток вчера» на месте', stockHeads.indexOf('Остаток вчера') !== -1);
  ok('текущее количество видно в графе «Конец дня»', stockHeads.indexOf('Конец дня') !== -1);

  /* ================= 3. модалка пересчёта работает ================= */
  if (recountBtn) recountBtn.click();
  await wait(150);
  const modal = w.document.querySelector('.modal-overlay');
  ok('«Пересчёт» открывает окно инвентаризации', !!modal && /Пересчёт склада/.test(modal.textContent));
  const inputs = modal ? Array.prototype.slice.call(modal.querySelectorAll('[data-recount-input]')) : [];
  ok('в окне есть поле на каждый товар', inputs.length >= 3, 'полей: ' + inputs.length);
  const pr2Row = Array.prototype.slice.call((modal || w.document).querySelectorAll('[data-recount-row]')).filter(tr => tr.getAttribute('data-pid') === 'pr2')[0];
  const pr2Input = pr2Row ? pr2Row.querySelector('[data-recount-input]') : null;
  ok('в окне есть строка товара «Бантик»', !!pr2Input);
  if (pr2Input) {
    pr2Input.value = '7';
    pr2Input.dispatchEvent(new w.Event('input', { bubbles: true }));
    ok('разница считается на лету', /\+\s*4|4/.test(pr2Row.querySelector('[data-recount-diff]').textContent));
    const applyBtn = modal.querySelector('#recountApply');
    if (applyBtn) applyBtn.click();
  }
  await wait(300);
  ok('«Применить пересчёт» меняет остаток на фактический', !!row('pr2') && row('pr2').qty === 7, 'qty = ' + (row('pr2') ? row('pr2').qty : '—'));
  ok('окно закрылось', !w.document.querySelector('.modal-overlay'));

  /* ================= 4. продавец: только просмотр ================= */
  const sellerDom = await boot(baseDB('seller', 'u_s'), '#/stock');
  const sw = sellerDom.window;
  ok('продавцу не показывают кнопку «Пересчёт»', !sw.document.getElementById('stockPageRecount'));
  ok('у продавца нет кнопок правки в строках',
    !sw.document.querySelector('#stockQtyBox [data-edit]') && !sw.document.querySelector('#stockQtyBox [data-step]'));
  ok('у продавца нет кнопок «−1 / +1»', !sw.document.querySelector('#stockQtyBox [data-step]'));
  const sellerBox = sw.document.getElementById('stockQtyBox');
  ok('и подписано «только просмотр»', !!sellerBox && /только просмотр/.test(sellerBox.textContent));
  ok('но остатки он видит', !!sellerBox && /шт/.test(sellerBox.textContent));

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  dom.window.close();
  sellerDom.window.close();
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
