/**
 * «Неполный склад и прочерки» — жалоба с телефона продавца.
 *
 * Что было: товар назначен на точку, но складской строки на этой точке нет —
 * в таблице стоял голый прочерк «—», а в кассе такой товар вообще считался
 * «без учёта» и продавался без ограничения. Владелец видел «наличие» (сумма
 * по точкам в «Товарах»), продавец — прочерк и «нет», и никто не понимал,
 * где лежит остаток.
 *
 * Что проверяем:
 *   1. «Склад»: у товара без строки на точке, но с остатком на другой точке,
 *      админ видит «Перевести N шт» — то есть товар не «пропал», а лежит рядом;
 *   2. «Склад» продавца: без чужих точек, но с понятной подписью вместо
 *      пустого прочерка;
 *   3. касса: такой товар — «нет на этой точке» (а не «без учёта»), продать
 *      его нельзя; товар, которого нет нигде, по-прежнему «без учёта»;
 *   4. разметка таблицы склада пригодна для телефона: первая колонка
 *      закреплена, подписи короткие (иначе названия уезжают при прокрутке).
 *
 * Запуск: cd app && python3 build.py && node test/stock-missing-row.js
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
const LIES = 'Серьги «Лиса»';     // 4 шт на «Центральной», на точке продавца строки нет
const FREE = 'Браслет без учёта'; // нет нигде — остаётся «без учёта»

function makeDB(role) {
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' },
      { id: 'u_s', username: 'alina', fullName: 'Алина', role: 'seller', pointIds: ['p2'], createdAt: 2, passHash: 'x' }
    ],
    points: [
      { id: 'p1', name: 'Центральная', createdAt: 1 },
      { id: 'p2', name: 'Новая точка', createdAt: 2 }
    ],
    categories: [{ id: 'c1', name: 'Украшения' }],
    products: [
      { id: 'pr_lies', name: LIES, price: 3000, categoryId: 'c1', pointIds: ['p1', 'p2'], createdAt: 1 },
      { id: 'pr_free', name: FREE, price: 1000, categoryId: 'c1', pointIds: ['p1', 'p2'], createdAt: 2 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    // Строка только на «Центральной». У точки продавца строки нет вовсе.
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr_lies', qty: 4, baseQty: 0, updatedAt: NOW - 3600000,
        history: [{ delta: 4, kind: 'supply', note: 'Поставка', at: NOW - 3600000 }] }
    ],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: role === 'admin' ? 'u_a' : 'u_s', at: NOW }
  };
}

async function boot(db, hash) {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + (hash || '#/cash'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.innerWidth = 390; w.innerHeight = 844; w.devicePixelRatio = 3;
      w.matchMedia = w.matchMedia || function (q) {
        return { matches: /max-width:\s*(3\d\d|4\d\d|5\d\d|6\d\d|7\d\d)px/.test(q), media: q,
          addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
    }
  });
  await wait(1800);
  return dom;
}

async function go(dom, page) {
  dom.window.location.hash = '#/' + page;
  dom.window.dispatchEvent(new dom.window.Event('hashchange'));
  await wait(800);
}

function cardText(dom, name) {
  const cards = [...dom.window.document.querySelectorAll('[data-product]')];
  const hit = cards.map(b => b.textContent.replace(/\s+/g, ' ').trim()).filter(t => t.indexOf(name) !== -1);
  return hit[0] || '';
}

function pickPoint(dom, id) {
  const sel = dom.window.document.getElementById('stockPagePoint') || dom.window.document.getElementById('cashPoint');
  if (!sel) return false;
  sel.value = id;
  sel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  return true;
}

(async () => {
  console.log('\n=== Товар без складской строки на точке: прочерк, «нет» и где лежит остаток ===');

  /* ---------- 1. Касса админа ---------- */
  const admin = await boot(makeDB('admin'), '#/cash');
  ok('касса админа переключается на точку продавца', pickPoint(admin, 'p2'));
  await wait(800);
  const liesCard = cardText(admin, 'Лиса');
  ok('товар виден в кассе (не пропал из-за отсутствия строки)', !!liesCard, liesCard.slice(0, 80));
  ok('подписан «нет», а не «без учёта»', /нет/.test(liesCard) && !/без учёта/.test(liesCard), liesCard);
  ok('и указано, где лежит остаток: «есть 4 шт · Центральная»',
    /есть 4 шт/.test(liesCard) && /Центральная/.test(liesCard), liesCard);
  const outBtn = [...admin.window.document.querySelectorAll('[data-product]')]
    .find(b => (b.textContent || '').indexOf('Лиса') !== -1);
  ok('товар помечен как недоступный к продаже', !!outBtn && outBtn.classList.contains('out'),
    outBtn ? outBtn.className : 'кнопка не найдена');
  const freeCard = cardText(admin, 'без учёта');
  ok('товар, которого нет нигде, по-прежнему «без учёта»', /без учёта/.test(freeCard), freeCard);

  /* ---------- 2. Склад админа: где лежит остаток ---------- */
  await go(admin, 'stock');
  pickPoint(admin, 'p2');
  await wait(900);
  const adminTable = (admin.window.document.getElementById('stockTable') || {}).textContent || '';
  ok('в «Складе» строка товара есть, хотя складской записи нет', adminTable.indexOf('Лиса') !== -1);
  ok('админ видит «Перевести 4 шт» и точку, где остаток',
    /Перевести 4 шт/.test(adminTable) && /Центральная/.test(adminTable),
    adminTable.replace(/\s+/g, ' ').slice(0, 160));
  ok('у товара без остатка нигде — пояснение, что остаток не введён',
    /остаток на точке не введён/.test(adminTable));

  /* ---------- 3. Склад продавца: понятно и без чужих точек ---------- */
  const seller = await boot(makeDB('seller'), '#/stock');
  const sellerTable = (seller.window.document.getElementById('stockTable') || {}).textContent || '';
  ok('склад продавца показывает товар', sellerTable.indexOf('Лиса') !== -1);
  ok('продавцу не показываются чужие точки', !/Центральная/.test(sellerTable),
    sellerTable.replace(/\s+/g, ' ').slice(0, 160));
  ok('вместо пустого прочерка — «нет остатка на этой точке»',
    /нет остатка на этой точке/.test(sellerTable));
  ok('и подпись, что остаток вносит администратор',
    /остаток вносит администратор/.test(sellerTable));

  /* ---------- 4. Разметка под телефон ---------- */
  const table = admin.window.document.getElementById('stockTable');
  ok('таблица склада помечена как закреплённая (tbl-sticky)',
    !!table && table.classList.contains('tbl-sticky'), table ? table.className : 'нет таблицы');
  ok('первая колонка — «Товар» с классом stock-name',
    !!table && !!table.querySelector('thead th.stock-name') && !!table.querySelector('tbody td.stock-name'));
  ok('у длинных заголовков есть короткие подписи (data-short)',
    !!table && table.querySelectorAll('thead th[data-short]').length >= 2,
    table ? String(table.querySelectorAll('thead th[data-short]').length) : '');
  ok('полный текст заголовка остался в разметке',
    !!table && /Остаток вчера/.test(table.textContent) && /Конец дня/.test(table.textContent));
  const css = (html.match(/<style[^>]*>([\s\S]*?)<\/style>/) || ['', ''])[1];
  ok('в CSS колонка «Товар» действительно закреплена',
    /\.tbl-sticky td\.stock-name\s*\{[^}]*position:\s*sticky/.test(css) && /left:\s*0/.test(css));
  ok('на телефоне показывается короткая подпись из data-short',
    /\.tbl-sticky thead th\[data-short\]::after\s*\{\s*content:\s*attr\(data-short\)/.test(css));
  const dayTable = admin.window.document.getElementById('dayReportTable');
  ok('отчёт склада тоже закреплён и не ломает колонку «Итого»',
    !!dayTable && dayTable.classList.contains('tbl-sticky') &&
    !!dayTable.querySelector('tr.row-total td.stock-name') && !dayTable.querySelector('tr.row-total td[colspan]'));

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
