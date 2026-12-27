/**
 * «У товаров пропадают категории и назначение на точках» — почему и как проверяем.
 *
 * Причина (найдена по коду): карточка товара при сохранении берёт категорию из
 * выпадающего списка и точки из галочек. Если на устройстве в этот момент нет
 * категорий или точек (новый телефон, ещё не пришёл снимок с сервера, категорию
 * удалили, точка переименована), список пустой — и сохранение молча записывало
 * `categoryId: ''` и `pointIds: []`. После синхронизации это уезжало на сервер,
 * и товар исчезал из кассы («Не назначен») у всех. То же с формой склада:
 * `pointIds` строкой («p1,p2») раньше превращались в пустой массив.
 *
 * Что проверяем:
 *   1. `repairDBShapes` понимает `pointIds` строкой и не теряет назначения;
 *   2. правка товара без списка точек/категорий на устройстве НЕ стирает их;
 *   3. правка товара с удалённой категорией НЕ перекидывает его в другую;
 *   4. снятая галочка точки по-прежнему снимает точку (не «залечили» слишком сильно);
 *   5. «Проверка» показывает товары без категории и без точки — чтобы их было видно.
 *
 * Запуск: cd app && python3 build.py && node test/product-links.js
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

/**
 * Боевая база: две точки, категория, товар в двух точках.
 * options.points / options.categories = [] — «устройство, которому ещё не приехали данные».
 */
function makeDB(options) {
  options = options || {};
  const points = options.points || [
    { id: 'p1', name: 'Центральная', createdAt: 1 },
    { id: 'p2', name: 'Гипс • Керуен', createdAt: 2 }
  ];
  const categories = options.categories || [{ id: 'c1', name: 'Гипс' }];
  return {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' }],
    points: points,
    categories: categories,
    products: [
      { id: 'pr_rus', name: 'Ариэль Русалка', price: 2000, categoryId: 'c1', pointIds: ['p1', 'p2'], createdAt: 1, updatedAt: 1 },
      { id: 'pr_no', name: 'Без категории и точки', price: 500, categoryId: '', pointIds: [], createdAt: 2, updatedAt: 2 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr_rus', qty: 3, baseQty: 0, updatedAt: NOW - 7200000,
        history: [{ delta: 3, kind: 'supply', note: 'Поставка', at: NOW - 7200000 }] }
    ],
    // productsAssignedOnce — боевая база давно прошла разовый перенос товаров
    // на все точки; иначе загрузка сама привяжет товар без точки и проверять будет нечего
    settings: { companyName: 'POS', importedRanges: [], productsAssignedOnce: true },
    session: { userId: 'u_a', at: NOW }
  };
}

async function boot(db, hash) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + (hash || '#/products'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.innerWidth = 1440; w.innerHeight = 900;
      w.matchMedia = w.matchMedia || function (q) {
        return { matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
    }
  });
  await wait(1600);
  dom.errors = errors;
  return dom;
}

/** Открыть карточку товара, поменять цену и сохранить — как это делает владелец */
async function editPrice(dom, productId, newPrice) {
  const btn = dom.window.document.querySelector('[data-edit="' + productId + '"],[data-edit2="' + productId + '"]');
  if (!btn) return false;
  btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await wait(600);
  const priceInput = dom.window.document.getElementById('prPrice');
  if (!priceInput) return false;
  priceInput.value = String(newPrice);
  dom.window.document.getElementById('prSave').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await wait(500);
  return true;
}

const product = (dom, id) => dom.window.eval(`(function(){ return JSON.parse(JSON.stringify((DB.products||[]).filter(function(p){return p.id==='${id}';})[0] || null)); })()`);

(async () => {
  console.log('\n=== Категории и точки товара: не пропадают при правке и синхронизации ===');

  /* ---------- 1. Строка вместо массива в pointIds ---------- */
  const dom0 = await boot(makeDB(), '#/dashboard');
  const fixed = dom0.window.repairDBShapes({
    points: [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'x', name: 'Товар', price: 100, categoryId: 'c1', pointIds: 'p1,p2' }],
    users: [], sales: [], stock: []
  });
  ok('pointIds строкой «p1,p2» превращаются в массив', Array.isArray(fixed.products[0].pointIds) && fixed.products[0].pointIds.join(',') === 'p1,p2',
    JSON.stringify(fixed.products[0].pointIds));
  const legacy = dom0.window.repairDBShapes({
    points: [{ id: 'p1', name: 'A' }], categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'old', name: 'Старый товар', price: 100, categoryId: 'c1' }],
    users: [], sales: [], stock: []
  });
  ok('товар из старых версий без поля точек не стал «не назначен»', legacy.products[0].pointIds === undefined,
    JSON.stringify(legacy.products[0].pointIds));

  /* ---------- 2. Устройство без точек и категорий: правка не стирает назначения ---------- */
  const dom2 = await boot(makeDB({ points: [], categories: [] }), '#/products');
  const opened2 = await editPrice(dom2, 'pr_rus', 2100);
  ok('карточка товара открылась даже без точек в базе', opened2);
  const after2 = product(dom2, 'pr_rus');
  ok('цена сохранилась', !!after2 && after2.price === 2100, after2 ? String(after2.price) : 'нет товара');
  ok('категория не стёрлась', !!after2 && after2.categoryId === 'c1', after2 ? String(after2.categoryId) : '');
  ok('назначение на точках не стёрлось', !!after2 && Array.isArray(after2.pointIds) && after2.pointIds.join(',') === 'p1,p2',
    after2 ? JSON.stringify(after2.pointIds) : '');

  /* ---------- 3. Категорию удалили — товар не перекидывается в другую ---------- */
  const dom3 = await boot(makeDB({ categories: [{ id: 'c2', name: 'Другая' }] }), '#/products');
  await editPrice(dom3, 'pr_rus', 2200);
  const after3 = product(dom3, 'pr_rus');
  ok('при удалённой категории товар остаётся в своей', !!after3 && after3.categoryId === 'c1', after3 ? String(after3.categoryId) : '');
  ok('и точки на месте', !!after3 && after3.pointIds.join(',') === 'p1,p2', after3 ? JSON.stringify(after3.pointIds) : '');

  /* ---------- 4. Снятая галочка точки по-прежнему снимает точку ---------- */
  const dom4 = await boot(makeDB(), '#/products');
  const editBtn = dom4.window.document.querySelector('[data-edit="pr_rus"],[data-edit2="pr_rus"]');
  editBtn.dispatchEvent(new dom4.window.MouseEvent('click', { bubbles: true }));
  await wait(600);
  const boxes = [...dom4.window.document.querySelectorAll('#prPoints input')];
  ok('в карточке есть галочки точек', boxes.length === 2, 'галочек: ' + boxes.length);
  const p2box = boxes.filter(b => b.value === 'p2')[0];
  if (p2box) {
    p2box.checked = false;
    p2box.dispatchEvent(new dom4.window.Event('change', { bubbles: true }));
  }
  dom4.window.document.getElementById('prSave').dispatchEvent(new dom4.window.MouseEvent('click', { bubbles: true }));
  await wait(500);
  const after4 = product(dom4, 'pr_rus');
  ok('снятая точка убирается из товара (без «залечивания» лишнего)', !!after4 && after4.pointIds.join(',') === 'p1',
    after4 ? JSON.stringify(after4.pointIds) : '');

  /* ---------- 5. «Проверка» видит товары без категории и без точки ---------- */
  /* ---------- 6. Автопочинка: точки из истории продаж ---------- */
  const dbSales = makeDB();
  dbSales.products.push(
    { id: 'pr_sold', name: 'Продавался и потерял точки', price: 900, categoryId: 'c1', pointIds: [], createdAt: 3, updatedAt: 3 },
    { id: 'pr_cleared', name: 'Точки сняли руками', price: 700, categoryId: 'c1', pointIds: [], createdAt: 4, updatedAt: 4, pointsClearedAt: NOW - 86400000 }
  );
  dbSales.sales = [
    { id: 's1', code: 'S1', userId: 'u_a', userName: 'Владелец', pointId: 'p2', items: [{ productId: 'pr_sold', name: 'Продавался и потерял точки', price: 900, qty: 1 }],
      total: 900, payment: 'cash', cashAmount: 900, qrAmount: 0, createdAt: NOW - 86400000, updatedAt: NOW - 86400000 },
    { id: 's2', code: 'S2', userId: 'u_a', userName: 'Владелец', pointId: 'p2', items: [{ productId: 'pr_cleared', name: 'Точки сняли руками', price: 700, qty: 1 }],
      total: 700, payment: 'cash', cashAmount: 700, qrAmount: 0, createdAt: NOW - 259200000, updatedAt: NOW - 259200000 }
  ];
  const dom6 = await boot(dbSales, '#/products');
  const afterRepair = dom6.window.eval('JSON.stringify(repairPointLinks())');
  const sold = product(dom6, 'pr_sold');
  const cleared = product(dom6, 'pr_cleared');
  ok('точка вернулась по истории продаж', !!sold && sold.pointIds.join(',') === 'p2', sold ? JSON.stringify(sold.pointIds) : '');
  ok('снятые вручную точки не навязаны', !!cleared && cleared.pointIds.length === 0,
    cleared ? JSON.stringify(cleared.pointIds) : '');
  // Починка уже отработала при запуске приложения — повторный прогон
  // не должен ничего добавлять (иначе точки «прилипают» с каждым запуском).
  ok('повторная починка ничего не меняет', /"fixed":0/.test(afterRepair) && /"added":0/.test(afterRepair), afterRepair);

  /* ---------- 7. «Проверка» видит товары без категории и без точки ---------- */
  const dom5 = await boot(makeDB(), '#/check');
  const items = dom5.window.PosSelfCheck.run(dom5.window.getUser('u_a')).items;
  const find = (needle) => items.filter(it => String(it.title || '').toLowerCase().indexOf(needle) !== -1)[0] || null;
  const noCat = find('без категории');
  const noPoint = find('без точки');
  ok('«Проверка» сообщает о товаре без категории', !!noCat && /Без категории и точки/.test(noCat.detail || ''), noCat ? noCat.detail : 'проверки нет');
  ok('«Проверка» сообщает о товаре без точки', !!noPoint && /Без категории и точки/.test(noPoint.detail || ''), noPoint ? noPoint.detail : 'проверки нет');
  ok('это замечание, а не ошибка (данные целы)', !!noCat && noCat.level === 'warn' && !!noPoint && noPoint.level === 'warn');

  ok('на экранах нет JS-ошибок',
    dom2.errors.concat(dom3.errors, dom4.errors, dom5.errors).filter(e => !/Not implemented/i.test(e)).length === 0,
    dom2.errors.slice(0, 2).join(' | '));

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
