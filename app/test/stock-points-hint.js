/**
 * «Русалка не активна. Хотя в остатках у меня есть 3 шт» — владелец видит остаток,
 * продавец в кассе видит «нет».
 *
 * Что происходит на самом деле (проверяется ниже):
 *   остаток в приложении ведётся ОТДЕЛЬНО по каждой точке. В «Товарах» карточка
 *   показывает сумму по всем точкам («3 шт на складе»), а касса продавца — остаток
 *   только её точки. Если 3 шт лежат на «Центральной», а у продавца на точке 0,
 *   она честно видит «нет», а владелец — «3 шт». Оба правы, но понять это из
 *   интерфейса было нельзя: ни в кассе, ни в товарах не написано, ГДЕ лежит остаток.
 *
 * Что проверяем (новое поведение):
 *   1. stockElsewhere(pointId, productId) — где ещё лежит этот товар;
 *   2. касса админа: у товара с нулём на точке подпись «есть 3 шт · Центральная»;
 *   3. касса продавца: подписи о чужих точках НЕТ (правило: продавец видит только свою),
 *      но «нет» остаётся честным;
 *   4. «Товары»: вместо одного числа — разбивка по точкам («Центральная 3 · Гипс 0»);
 *   5. «Склад» на точке: у нулевой строки — «есть 3 шт · Центральная»;
 *   6. подсказка исчезает, когда остатка на других точках нет (не врёт и не мусорит).
 *
 * Запуск: cd app && python3 build.py && node test/stock-points-hint.js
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

const NOW = Date.now();
const RUSALKA = 'Ариэль Русалка';
const FREE = 'Распродажа 1000';

function makeDB(role) {
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' },
      { id: 'u_s', username: 'alina', fullName: 'Алина', role: 'seller', pointIds: ['p2'], createdAt: 2, passHash: 'x' }
    ],
    points: [
      { id: 'p1', name: 'Центральная', createdAt: 1 },
      { id: 'p2', name: 'Гипс • Керуен', createdAt: 2 }
    ],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr_rus', name: RUSALKA, price: 2000, categoryId: 'c1', pointIds: ['p1', 'p2'], createdAt: 1 },
      { id: 'pr_free', name: FREE, price: 1000, categoryId: 'c1', pointIds: ['p1', 'p2'], createdAt: 2 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    // Русалка: 3 шт на «Центральной» и учтённый ноль у продавца — ровно как на скриншоте.
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr_rus', qty: 3, baseQty: 0, updatedAt: NOW - 7200000,
        history: [{ delta: 3, kind: 'supply', note: 'Поставка', at: NOW - 7200000 }] },
      { id: 'st2', pointId: 'p2', productId: 'pr_rus', qty: 0, baseQty: 0, updatedAt: NOW - 3600000,
        history: [] }
    ],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: role === 'admin' ? 'u_a' : 'u_s', at: NOW }
  };
}

async function boot(db, hash) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + (hash || '#/cash'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.innerWidth = 390; w.innerHeight = 844; w.devicePixelRatio = 3;
      w.matchMedia = w.matchMedia || function (q) {
        return { matches: /max-width:\s*(3\d\d|4\d\d|5\d\d|7\d\d)px/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
    }
  });
  await wait(1800);
  dom.errors = errors;
  return dom;
}

async function go(dom, page) {
  dom.window.location.hash = '#/' + page;
  dom.window.dispatchEvent(new dom.window.Event('hashchange'));
  await wait(700);
}

/** Текст карточки товара в сетке кассы (пробелы схлопнуты) */
function cardText(dom, name) {
  const cards = [...dom.window.document.querySelectorAll('[data-product]')];
  const hit = cards.map(b => b.textContent.replace(/\s+/g, ' ').trim()).filter(t => t.indexOf(name) !== -1);
  return hit[0] || '';
}

/** Открыть кассу продавца: приход + сверка склада, иначе касса закрыта гейтом */
function openSellerShift(dom) {
  return dom.window.eval(`(function(){
    var u = DB.users.find(function(x){ return x.id === 'u_s'; });
    DB.time.push({ id: 't1', userId: u.id, date: dayKey(new Date()), arriveAt: Date.now() - 3600000,
      arriveGeo: null, leaveAt: null, leaveGeo: null, updatedAt: Date.now() });
    saveDB();
    saveStockCheck({ pointId: 'p2', result: 'match' }, u);
    return true;
  })()`);
}

/** Переключить точку в кассе, как это делает админ селектом #cashPoint */
async function pickCashPoint(dom, pointId) {
  const sel = dom.window.document.getElementById('cashPoint');
  if (!sel) return false;
  sel.value = pointId;
  sel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await wait(700);
  return true;
}

(async () => {
  console.log('\n=== Остаток на другой точке: «нет» у продавца против «3 шт» у владельца ===');

  /* ---------- 1. Функция-помощник ---------- */
  const admin = await boot(makeDB('admin'), '#/cash');
  const w = admin.window;
  const call = (name, ...args) => (typeof w[name] === 'function' ? w[name].apply(w, args) : undefined);

  ok('есть stockElsewhere — где ещё лежит товар', typeof w.stockElsewhere === 'function');
  const elsewhere = call('stockElsewhere', 'p2', 'pr_rus') || [];
  ok('stockElsewhere находит 3 шт на «Центральной»',
    elsewhere.length === 1 && elsewhere[0].pointId === 'p1' && elsewhere[0].qty === 3,
    JSON.stringify(elsewhere.map(x => x.name + ': ' + x.qty)));
  ok('своя точка в список не попадает', !elsewhere.some(x => x.pointId === 'p2'));
  ok('товар без учёта на других точках не выдумывается', (call('stockElsewhere', 'p2', 'pr_free') || []).length === 0);

  /* ---------- 2. Касса администратора: видно, где лежит остаток ---------- */
  const switched = await pickCashPoint(admin, 'p2');
  ok('касса админа переключается на точку продавца', switched);
  const adminRus = cardText(admin, 'Русалка');
  ok('в кассе админа товар на нуле подписан «нет»', /нет/.test(adminRus), adminRus);
  ok('и рядом написано, где он есть: «есть 3 шт · Центральная»',
    /есть 3 шт/.test(adminRus) && /Центральная/.test(adminRus), adminRus);
  const adminFree = cardText(admin, 'Распродажа');
  ok('у товара без учёта подсказки о других точках нет', /без учёта/.test(adminFree) && !/есть \d+ шт/.test(adminFree), adminFree);

  /* ---------- 3. Касса продавца: «нет», но без чужих точек ---------- */
  const sellerDom = await boot(makeDB('seller'), '#/dashboard');
  openSellerShift(sellerDom);
  await go(sellerDom, 'cash');
  const sellerRus = cardText(sellerDom, 'Русалка');
  ok('продавец видит «нет» на своей точке', /нет/.test(sellerRus), sellerRus);
  ok('продавцу не показываются другие точки (правило изоляции)',
    !/Центральная/.test(sellerRus) && !/есть 3 шт/.test(sellerRus), sellerRus);
  ok('у продавца остаётся понятная подпись, что остаток вносит админ',
    /администратор/i.test(sellerRus) || /уточните/i.test(sellerRus), sellerRus);

  /* ---------- 4. «Товары»: разбивка по точкам вместо одного числа ---------- */
  await go(admin, 'products');
  const badge = (name) => {
    const cards = [...admin.window.document.querySelectorAll('.prod-card, [data-product]')];
    const hit = cards.map(c => c.textContent.replace(/\s+/g, ' ')).filter(t => t.indexOf(name) !== -1);
    return hit[0] || '';
  };
  const prodRus = badge('Русалка');
  ok('в «Товарах» видно обе точки с числами', /Центральная\s*·?\s*3/.test(prodRus) && /Гипс\s*•?\s*Керуен\s*·?\s*0/.test(prodRus), prodRus);
  ok('и не осталось только «3 шт на складе» без пояснения', !/^[^•]*3 шт на складе\s*$/.test(prodRus.trim()), prodRus.slice(0, 120));

  /* ---------- 5. «Склад» на точке: у нулевой строки — где лежит остаток ---------- */
  await go(admin, 'stock');
  const picked = await (async () => {
    const sel = admin.window.document.getElementById('stockPagePoint');
    if (!sel) return false;
    sel.value = 'p2';
    sel.dispatchEvent(new admin.window.Event('change', { bubbles: true }));
    await wait(700);
    return true;
  })();
  ok('на «Складе» выбирается точка продавца', picked);
  const stockTable = (admin.window.document.getElementById('stockTable') || {}).textContent || '';
  ok('в строке товара написано, где он есть', /Перевести 3 шт/.test(stockTable) && /Центральная/.test(stockTable),
    (stockTable.match(/Русалка[^]{0,160}/) || [''])[0].replace(/\s+/g, ' '));

  /* ---------- 6. Подсказка не врёт: убрали остаток — убралась подсказка ---------- */
  admin.window.eval(`(function(){
    var r = DB.stock.find(function(x){ return x.pointId === 'p1' && x.productId === 'pr_rus'; });
    r.history.push({ delta: -3, kind: 'writeoff', note: 'Списание', at: Date.now() });
    r.qty = 0;
    r.updatedAt = Date.now();
    saveDB();
    return true;
  })()`);
  await go(admin, 'cash');
  await pickCashPoint(admin, 'p2');
  const after = cardText(admin, 'Русалка');
  ok('после списания подсказки о других точках нет', /нет/.test(after) && !/есть 3 шт/.test(after), after);

  /* ---------- 7. «Перевести сюда»: остаток переезжает на нужную точку ---------- */
  const admin2 = await boot(makeDB('admin'), '#/stock');
  const pickStockPoint = async (dom, pointId) => {
    const sel = dom.window.document.getElementById('stockPagePoint');
    if (!sel) return false;
    sel.value = pointId;
    sel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await wait(700);
    return true;
  };
  await pickStockPoint(admin2, 'p2');
  const link = admin2.window.document.querySelector('[data-transfer]');
  ok('в нулевой строке склада есть действие «перевести»', !!link);
  if (link) {
    link.dispatchEvent(new admin2.window.MouseEvent('click', { bubbles: true }));
    await wait(600);
  }
  const hasModal = !!admin2.window.document.getElementById('transferQty');
  ok('открылось окно перевода', hasModal);
  if (hasModal) {
    admin2.window.document.getElementById('transferQty').value = '3';
    const fromSel = admin2.window.document.getElementById('transferFrom');
    ok('источник подставлен — «Центральная»', !!fromSel && /Центральная/.test((fromSel.textContent || '') + ' ' + (fromSel.value || '')));
    admin2.window.document.getElementById('transferGo').dispatchEvent(new admin2.window.MouseEvent('click', { bubbles: true }));
    await wait(900);
  }
  const moved = admin2.window.eval(`(function(){
    var a = stockRow('p1','pr_rus'), b = stockRow('p2','pr_rus');
    return { p1: a ? a.qty : null, p2: b ? b.qty : null,
      notes: ((b && b.history) || []).map(function(h){ return h.note; }).slice(0, 4),
      diff1: a ? stockBalanceDiff(a) : 0, diff2: b ? stockBalanceDiff(b) : 0 };
  })()`);
  ok('перевод списал 3 шт с «Центральной»', moved.p1 === 0, 'p1 = ' + moved.p1);
  ok('и поставил 3 шт на точку продавца', moved.p2 === 3, 'p2 = ' + moved.p2);
  ok('в истории видно, откуда пришло', (moved.notes || []).some(n => /Перевод/.test(n)), (moved.notes || []).join(' | '));
  ok('журнал обеих строк сходится с остатком', moved.diff1 === 0 && moved.diff2 === 0, moved.diff1 + '/' + moved.diff2);
  await go(admin2, 'cash');
  await pickCashPoint(admin2, 'p2');
  const afterTransfer = cardText(admin2, 'Русалка');
  ok('в кассе товар стал доступен: «3 шт», без «нет»', /3 шт/.test(afterTransfer) && !/нет/.test(afterTransfer), afterTransfer);
  const tooMany = admin2.window.transferStock({ productId: 'pr_rus', fromPointId: 'p1', toPointId: 'p2', qty: 5 }, admin2.window.getUser('u_a'));
  ok('перевод больше остатка не проходит', !!(tooMany && tooMany.error));

  ok('на экранах нет JS-ошибок', admin.errors.filter(e => !/Not implemented/i.test(e)).length === 0,
    admin.errors.slice(0, 2).join(' | '));

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
