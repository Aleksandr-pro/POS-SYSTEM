/**
 * Чистка интерфейса: проверяем, что удалённое исчезло, а нужное осталось.
 *
 * Проверки по факту, а не «на глаз»:
 *  1. меню администратора: 10 пунктов, нет «Помощи» и «Ручных продаж»;
 *  2. «Панель»: «Динамика продаж» и «Топ товаров» на месте, кнопки «Убрать заглушки» нет;
 *  3. «Аналитика»: нет графика «Выручка и расходы» и блока «Топ товаров»,
 *     остались «Структура оплат» и «Продажи по точкам»;
 *  4. «Настройки»: нет кнопки «Устройства и версии» и ссылки на «Помощь»;
 *  5. «Касса»: кнопка «Внести продажу вручную» есть у админа и нет у продавца;
 *  6. ручная продажа из Кассы реально сохраняется (manual-запись, точная сумма).
 *
 * Запуск: cd app && node test/ui-cleanup.js
 * Коды выхода: 0 — всё сошлось, 1 — есть падения, 2 — нет сборки/зависимостей.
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
const DAY = 24 * 60 * 60 * 1000;

function dayKey(d) {
  const x = new Date(d);
  const p = n => (n < 10 ? '0' + n : String(n));
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}

/** Локальная база: админ, продавец, точка, товар, пара продаж */
function makeDB() {
  const now = Date.now();
  return {
    version: 1,
    users: [
      { id: 'u_admin', username: 'owner', fullName: 'Владелец Сети', role: 'admin', createdAt: 1 },
      { id: 'u_seller', username: 'seller', fullName: 'Айгуль Продавец', role: 'seller', pointIds: ['pt1'], createdAt: 1 }
    ],
    points: [{ id: 'pt1', name: 'Керуен', address: 'Абая 1' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'p1', name: 'Фигурка', price: 1500, pointIds: ['pt1'], createdAt: 1 }],
    stock: [{ id: 'st1', pointId: 'pt1', productId: 'p1', qty: 20 }],
    sales: [1, 2].map(i => ({
      id: 's' + i, code: 'S' + i, userId: 'u_admin', userName: 'Владелец Сети',
      pointId: 'pt1', pointName: 'Керуен', total: 1500, payment: 'cash',
      createdAt: now - i * 3600000, updatedAt: now - i * 3600000,
      items: [{ productId: 'p1', name: 'Фигурка', qty: 1, price: 1500 }]
    })),
    supplies: [], expenses: [], time: [], stockChecks: [], saleChanges: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_admin', at: now }
  };
}

async function boot(userId, opts) {
  opts = opts || {};
  const db = makeDB();
  db.session = { userId: userId, at: Date.now() };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.scrollTo = () => {};
      w.fetch = async () => ({ ok: false, status: 503, headers: { get: () => 'application/json' }, json: async () => ({ ok: false }), text: async () => '' });
    }
  });
  const w = dom.window;
  await wait(opts.warmup || 1600);
  return w;
}

/** Открыть раздел, как нажатие в меню */
async function go(w, page) {
  w.location.hash = '#/' + page;
  await wait(500);
  const root = w.document.getElementById('pageRoot');
  return root ? root.textContent : '';
}

const navNames = w => {
  try { return w.eval('Object.keys(window.PAGES||{})'); } catch (e) { return []; }
};

(async () => {
  const results = [];
  const note = (name, ok, extra) => results.push([name, !!ok, extra || '']);

  const admin = await boot('u_admin');

  /* ---------- 1. Меню ---------- */
  {
    const shell = admin.document.querySelector('.side-nav') || admin.document.querySelector('.sidebar') || admin.document.body;
    const text = shell.textContent || '';
    const navCount = admin.document.querySelectorAll('[data-nav]').length
      ? Array.from(admin.document.querySelectorAll('[data-nav]')).map(b => b.getAttribute('data-nav'))
      : [];
    const unique = Array.from(new Set(navCount));
    note('меню администратора: 10 разделов (найдено ' + unique.length + ')', unique.length === 10, unique.join(','));
    note('в меню нет «Помощи»', text.indexOf('Помощь') === -1);
    note('в меню нет «Ручных продаж»', text.indexOf('Ручные продажи') === -1);
    const pages = navNames(admin);
    note('в сборке нет страниц help и manual (' + pages.length + ' всего)',
      pages.indexOf('help') === -1 && pages.indexOf('manual') === -1, pages.join(','));
  }

  /* ---------- 2. Панель ---------- */
  {
    const text = await go(admin, 'dashboard');
    note('«Панель»: «Динамика продаж» на месте', /Динамика продаж/.test(text));
    note('«Панель»: «Топ товаров» на месте', /Топ товаров/.test(text));
    note('«Панель»: кнопки «Убрать заглушки» нет', !/Убрать заглушки/.test(text));
  }

  /* ---------- 3. Аналитика ---------- */
  {
    const text = await go(admin, 'analytics');
    note('«Аналитика»: графика «Выручка и расходы» нет', !/Выручка и расходы/.test(text));
    note('«Аналитика»: блока «Топ товаров» нет', !/Топ товаров/.test(text));
    note('«Аналитика»: «Структура оплат» на месте', /Структура оплат/.test(text));
    note('«Аналитика»: «Продажи по точкам» на месте', /Продажи по точкам/.test(text));
    note('«Аналитика»: канваса графика нет', !admin.document.getElementById('anChart'));
  }

  /* ---------- 4. Настройки ---------- */
  {
    await go(admin, 'settings');
    await wait(400);
    note('«Настройки»: кнопки «Устройства и версии» нет', !admin.document.getElementById('srvDevices'));
    const helpLinks = Array.from(admin.document.querySelectorAll('a[href="#/help"]'));
    note('«Настройки»: ссылки на «Помощь» нет', helpLinks.length === 0);
  }

  /* ---------- 5. Касса: кнопка ручной продажи ---------- */
  {
    await go(admin, 'cash');
    await wait(400);
    const btn = admin.document.getElementById('cashManualSale');
    note('«Касса»: у админа есть «Внести продажу вручную»', !!btn);

    /* ---------- 6. ручная продажа из Кассы ---------- */
    if (btn) {
      btn.click();
      await wait(500);
      const overlay = admin.document.querySelector('.modal-overlay');
      note('кнопка открывает форму ручной продажи', !!overlay && !!admin.document.getElementById('msForm'));
      const dateEl = admin.document.getElementById('msDate');
      const timeEl = admin.document.getElementById('msTime');
      const productEl = admin.document.getElementById('msProduct');
      const qtyEl = admin.document.getElementById('msQty');
      const addBtn = admin.document.getElementById('msAdd');
      const saveBtn = admin.document.getElementById('msSave');
      note('в форме есть дата, время, товар и кнопка «Добавить»',
        !!(dateEl && timeEl && productEl && addBtn && saveBtn));

      if (dateEl && addBtn && saveBtn) {
        const past = dayKey(Date.now() - 3 * DAY);
        dateEl.value = past;
        dateEl.dispatchEvent(new admin.Event('change', { bubbles: true }));
        if (timeEl) { timeEl.value = '14:30'; timeEl.dispatchEvent(new admin.Event('change', { bubbles: true })); }
        if (qtyEl) qtyEl.value = '2';
        await wait(200);
        addBtn.click();
        await wait(300);
        saveBtn.click();
        await wait(700);
        const saved = admin.eval('(DB.sales||[]).filter(function(s){return !!s.manual;}).map(function(s){return {total:s.total, manual:s.manual, at:s.createdAt, items:(s.items||[]).length};})');
        const sale = saved && saved[0];
        note('ручная продажа сохранилась (' + (saved ? saved.length : 0) + ')', !!sale);
        note('сумма точная: 2 × 1500 = 3000 (получено ' + (sale ? sale.total : '—') + ')', !!sale && sale.total === 3000);
        note('у записи стоит отметка «вручную»', !!sale && sale.manual === true);
        note('дата записи — прошлая (' + past + ')', !!sale && dayKey(sale.at) === past);
      }
    }
  }

  /* ---------- продавец ---------- */
  {
    const seller = await boot('u_seller');
    await go(seller, 'cash');
    await wait(600);
    note('«Касса»: у продавца нет кнопки ручной продажи', !seller.document.getElementById('cashManualSale'));
    const shell = seller.document.querySelector('.side-nav') || seller.document.querySelector('.sidebar') || seller.document.body;
    const text = shell.textContent || '';
    note('у продавца в меню нет «Помощи» и «Ручных продаж»',
      text.indexOf('Помощь') === -1 && text.indexOf('Ручные продажи') === -1);
  }

  let bad = 0;
  results.forEach(([name, ok, extra]) => {
    if (!ok) bad++;
    console.log((ok ? '  ✓ ' : '  ✗ ') + name + (!ok && extra ? ' [' + extra + ']' : ''));
  });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})().catch(e => {
  console.error('Исключение в тесте:', e && e.stack || e);
  process.exit(3);
});
