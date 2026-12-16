/**
 * Сверка выручки за сегодня по каждой точке: устройство против сервера.
 * Раздел «Проверка» → группа «Выручка».
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

const DAY = 86400000;

function makeDb() {
  const now = Date.now();
  const today = new Date(); today.setHours(10, 0, 0, 0);
  const at = today.getTime();
  const yesterday = at - DAY;
  const sale = (id, pointId, total, payment, when) => ({
    id, code: id, userId: 'u_s', userName: 'Продавец', pointId, total, payment,
    createdAt: when, updatedAt: when, items: [{ productId: 'pr1', name: 'Ф', qty: 1, price: total }]
  });
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_s', username: 's', fullName: 'Продавец', role: 'seller', pointIds: ['p1'], createdAt: 1 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1', 'p2'], createdAt: 1 }],
    sales: [
      sale('s1', 'p1', 5000, 'cash', at),
      sale('s2', 'p1', 7000, 'qr', at + 1000),
      sale('s3', 'p1', 3000, 'mixed', at + 2000),
      sale('s4', 'p2', 2000, 'cash', at + 3000),
      sale('s9', 'p1', 9999, 'cash', yesterday)      // вчерашняя — не должна попасть
    ],
    expenses: [], stock: [], supplies: [], saleChanges: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
}

function boot(opts) {
  const dom = new JSDOM(html, {
    url: (opts && opts.url) || 'https://pos.test/#/dashboard',
    runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(makeDb()));
      // устройство уже входило в сервер: адрес и ключ есть, автосинхронизация выключена
      w.localStorage.setItem('poskontrol_server', JSON.stringify({
        url: 'https://pos-system.my-tt-accaunt235.workers.dev', token: 'test-token', autoSync: false
      }));
      w.matchMedia = w.matchMedia || function () {
        return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  return dom.window;
}

const dayRange = () => {
  const from = new Date(); from.setHours(0, 0, 0, 0);
  return { from: from.getTime(), to: from.getTime() + DAY };
};

(async () => {
  const results = [];
  const check = (name, cond, extra) => results.push([name, !!cond, extra]);

  const w = boot();
  await wait(1500);
  const realRevenue = w.POS_API.revenueRange;      // настоящая функция — вернём после подмен
  const admin = w.currentUser();
  const seller = w.DB.users.find(u => u.id === 'u_s');
  const { from, to } = dayRange();

  /* 1. Локальная выручка считается по чекам, вчерашние не попадают */
  const local = w.PosSelfCheck.localRevenue(from, to, admin);
  check('точка Керуен: 15 000 ₸ и 3 чека', local.p1 && local.p1.total === 15000 && local.p1.count === 3, JSON.stringify(local.p1));
  check('нал и Kaspi считаются раздельно', local.p1.cash === 5000 && local.p1.qr === 7000 && local.p1.mixed === 3000);
  check('вторая точка: 2 000 ₸, 1 чек', local.p2 && local.p2.total === 2000 && local.p2.count === 1);
  check('вчерашний чек не попал', Object.keys(local).every(k => local[k].total !== 9999));
  const sellerLocal = w.PosSelfCheck.localRevenue(from, to, seller);
  check('продавцу считается только его точка', !!sellerLocal.p1 && !sellerLocal.p2);

  /* 2. Сервер отдаёт ровно то же — всё сходится */
  const same = {
    p1: { pointId: 'p1', count: 3, total: 15000, cash: 5000, qr: 7000, mixed: 3000 },
    p2: { pointId: 'p2', count: 1, total: 2000, cash: 2000, qr: 0, mixed: 0 }
  };
  w.POS_API.revenueRange = () => Promise.resolve({ ok: true, points: same });
  let items = await w.PosSelfCheck.checkRevenue(admin);
  check('совпадающие точки отмечены «совпадает»', items.filter(i => /совпадает/.test(i.title)).length === 2);
  check('итог сверки — выручка сходится', items.some(i => i.title === 'Выручка за сегодня сходится' && i.level === 'ok'));
  check('в итоге суммы устройства и сервера', items.some(i => i.detail.indexOf('15 000') !== -1 || i.detail.indexOf('17 000') !== -1));
  check('есть пояснение, как считается', items.some(i => i.title === 'Как считается'));

  /* 3. На сервере больше — надо обновить данные */
  w.POS_API.revenueRange = () => Promise.resolve({
    ok: true,
    points: {
      p1: { pointId: 'p1', count: 4, total: 20000, cash: 10000, qr: 7000, mixed: 3000 },
      p2: { pointId: 'p2', count: 1, total: 2000, cash: 2000, qr: 0, mixed: 0 }
    }
  });
  items = await w.PosSelfCheck.checkRevenue(admin);
  const more = items.find(i => i.title.indexOf('Керуен: расходится') !== -1);
  check('расхождение по точке ловится', !!more && more.level === 'warn');
  check('показана разница 5 000', !!more && more.detail.indexOf('разница 5 000') !== -1, more && more.detail);
  check('подсказка — обновить данные', !!more && more.hint.indexOf('Обновить данные') !== -1);
  check('итог говорит о расхождениях', items.some(i => /^Расходятся/.test(i.title) && i.level === 'warn'));

  /* 4. На устройстве больше — надо отправить */
  w.POS_API.revenueRange = () => Promise.resolve({
    ok: true,
    points: { p1: { pointId: 'p1', count: 3, total: 15000, cash: 5000, qr: 7000, mixed: 3000 } }
  });
  items = await w.PosSelfCheck.checkRevenue(admin);
  const unsent = items.find(i => i.title.indexOf('Скай: расходится') !== -1);
  check('неотправленная точка ловится', !!unsent && unsent.level === 'warn');
  check('подсказка — отправить сейчас', !!unsent && unsent.hint.indexOf('Отправить сейчас') !== -1, unsent && unsent.hint);

  /* 5. Сумма та же, а способ оплаты другой — отдельная подсказка */
  w.POS_API.revenueRange = () => Promise.resolve({
    ok: true,
    points: {
      p1: { pointId: 'p1', count: 3, total: 15000, cash: 4000, qr: 8000, mixed: 3000 },
      p2: { pointId: 'p2', count: 1, total: 2000, cash: 2000, qr: 0, mixed: 0 }
    }
  });
  items = await w.PosSelfCheck.checkRevenue(admin);
  const pay = items.find(i => i.title.indexOf('Керуен: расходится') !== -1);
  check('расхождение по способу оплаты ловится', !!pay && pay.hint.indexOf('способ оплаты') !== -1, pay && pay.hint);

  /* 6. Продавцу сверка не показывает чужие точки */
  w.POS_API.revenueRange = () => Promise.resolve({ ok: true, points: same });
  items = await w.PosSelfCheck.checkRevenue(seller);
  check('продавцу только его точка', items.some(i => i.title.indexOf('Керуен') !== -1) && !items.some(i => i.title.indexOf('Скай') !== -1));

  /* 7. Чеки есть только на одной стороне (проверка «нулей») */
  w.DB.sales = w.DB.sales.filter(s => s.id === 's9');   // сегодня чеков нет
  w.POS_API.revenueRange = () => Promise.resolve({ ok: true, points: {} });   // и на сервере тоже
  items = await w.PosSelfCheck.checkRevenue(admin);
  check('пустой день честно показан', items.some(i => i.title === 'За сегодня чеков ещё нет'), JSON.stringify(items.map(i => i.title)));

  /* 8. Ошибки сервера не ломают экран */
  w.DB.sales = makeDb().sales;
  w.POS_API.revenueRange = () => Promise.reject(new Error('Дневной лимит базы исчерпан'));
  items = await w.PosSelfCheck.checkRevenue(admin);
  check('ошибка сверки показана понятно', items.some(i => i.title === 'Сверка выручки не удалась' && i.level === 'warn'));

  /* 9. Адрес запроса содержит период */
  const urls = [];
  w.fetch = (url) => { urls.push(String(url)); return Promise.reject(new Error('offline')); };
  w.POS_API.revenueRange = realRevenue;
  try { await w.POS_API.revenueRange(from, to); } catch (e) { /* сеть подменена — адрес уже записан */ }
  check('запрос идёт на /api/revenue с from и to',
    urls.some(u => u.indexOf('/api/revenue?from=' + from + '&to=' + to) !== -1), urls.join(' | '));
  check('в сборке есть серверный адрес выручки', html.indexOf("'/api/revenue?from='") !== -1);

  /* 10. Страница «Проверка» сама показывает выручку */
  w.POS_API.revenueRange = () => Promise.resolve({ ok: true, points: same });
  w.location.hash = '#/check';
  await wait(1200);
  const text = w.document.body.textContent || '';
  check('раздел «Выручка» есть на странице', text.indexOf('Выручка') !== -1);
  check('видно «совпадает»', text.indexOf('совпадает') !== -1);
  check('видно итог «Выручка за сегодня сходится»', text.indexOf('Выручка за сегодня сходится') !== -1);
  check('кнопка сверки на месте', text.indexOf('Сверить с сервером') !== -1);

  let bad = 0;
  results.forEach(([n, c, extra]) => {
    if (!c) { bad++; console.log('  ✗ ' + n + (extra ? ' — ' + extra : '')); }
    else console.log('  ✓ ' + n);
  });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
