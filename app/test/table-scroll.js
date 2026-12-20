/**
 * «Таблицы на телефоне не листаются: ведёшь пальцем — и оно слетает обратно».
 *
 * Что происходило: раздел с таблицей перерисовывается целиком (внутренний HTML
 * заменяется) по каждой синхронизации — а вместе с HTML обнуляется прокрутка
 * каждой обёртки таблицы, включая горизонтальную. Человек отлистывал таблицу
 * вправо, приходила синхронизация, и список возвращался в начало.
 *
 * Тест держит три правила:
 *   1. синхронизация, которая ничего не привезла, раздел не перерисовывает;
 *   2. пришла перерисовка — прокрутка таблицы (вбок и вниз) остаётся на месте;
 *   3. пока палец на экране / идёт прокрутка, перерисовка откладывается.
 *
 * Плюс проверка CSS: обёртка таблицы на телефоне не превращается во вторую
 * «коробку» со своей вертикальной прокруткой, а прокрутка не «утекает» на
 * страницу (overscroll-behavior: contain).
 *
 * Запуск: cd app && node test/table-scroll.js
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
const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('\n=== Прокрутка таблиц на телефоне не слетает ===');
  const now = Date.now();

  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'admin', fullName: 'Админ', role: 'admin', pointIds: ['p1'], createdAt: 1 }],
    points: [{ id: 'p1', name: 'Точка 1', createdAt: 1 }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Товар 1', price: 1000, pointIds: ['p1'], createdAt: 1 },
      { id: 'pr2', name: 'Товар 2', price: 1500, pointIds: ['p1'], createdAt: 1 }
    ],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, createdAt: 1, updatedAt: 1 },
      { id: 'st2', pointId: 'p1', productId: 'pr2', qty: 4, createdAt: 1, updatedAt: 1 }
    ],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now, pointId: 'p1' }
  };

  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/stock', runScripts: 'dangerously', pretendToBeVisual: true,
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

  const pageRoot = () => w.document.getElementById('pageRoot');
  const wrappers = () => Array.prototype.slice.call(pageRoot().querySelectorAll('.table-wrap'));
  const sync = detail => w.dispatchEvent(new w.CustomEvent('pos:sync', { detail: detail }));

  ok('раздел «Склад» открылся', !!pageRoot() && pageRoot().textContent.length > 0);
  ok('в разделе есть обёртка таблицы', wrappers().length > 0, wrappers().length + ' шт.');

  /* ---------- 1. пустая синхронизация ничего не трогает ---------- */
  const firstWrap = wrappers()[0];
  firstWrap.setAttribute('data-mark', 'first');
  sync({ pulled: 0, pushed: 4 });
  await wait(250);
  ok('синхронизация без новых данных раздел не перерисовывает',
    !!pageRoot().querySelector('[data-mark="first"]'), 'таблица осталась той же');

  /* ---------- 2. перерисовка сохраняет прокрутку таблицы ---------- */
  const before = wrappers()[0];
  before.scrollLeft = 140;
  before.scrollTop = 90;
  sync({ pulled: 2, pushed: 0 });
  await wait(200);
  const after = wrappers()[0];
  ok('пришли новые записи — раздел перерисован', after !== before);
  ok('горизонтальная прокрутка осталась на месте', after.scrollLeft === 140, 'scrollLeft=' + after.scrollLeft);
  ok('вертикальная прокрутка осталась на месте', after.scrollTop === 90, 'scrollTop=' + after.scrollTop);

  /* ---------- 3. во время прокрутки перерисовка откладывается ---------- */
  const live = wrappers()[0];
  live.setAttribute('data-mark', 'live');
  live.scrollLeft = 60;
  live.scrollTop = 20;
  // палец ведёт таблицу: браузер шлёт scroll на обёртку (событие не всплывает,
  // приложение слушает фазу перехвата)
  live.dispatchEvent(new w.Event('scroll'));
  sync({ pulled: 3 });
  await wait(300);
  ok('под пальцем раздел не перерисовывается',
    !!pageRoot().querySelector('[data-mark="live"]'), 'прокрутка не прерывается');
  await wait(1600);
  ok('после паузы в прокрутке данные всё-таки обновились',
    !pageRoot().querySelector('[data-mark="live"]'), 'перерисовка отложенная, не потерянная');
  const settled = wrappers()[0];
  ok('и прокрутка после отложенной перерисовки на месте',
    settled.scrollLeft === 60 && settled.scrollTop === 20,
    'scrollLeft=' + settled.scrollLeft + ' scrollTop=' + settled.scrollTop);

  /* ---------- 4. CSS: таблица не дерётся с прокруткой страницы ---------- */
  const wrapRule = (css.match(/\.table-wrap\s*\{[^}]*\}/) || [''])[0];
  ok('обёртка таблицы не отдаёт прокрутку странице (overscroll-behavior: contain)',
    /overscroll-behavior:\s*contain/.test(wrapRule), wrapRule.trim().slice(0, 80));
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const bodyRules = cssNoComments.match(/\nbody\s*\{[^}]*\}/g) || [];
  ok('у body нет -webkit-overflow-scrolling (из-за него вложенные прокрутки отпрыгивали)',
    bodyRules.length > 0 && !bodyRules.some(rule => /-webkit-overflow-scrolling\s*:\s*touch/.test(rule)),
    bodyRules.length + ' правил body');
  ok('на телефоне у обёртки таблицы нет своей вертикальной прокрутки',
    /\.table-wrap[^{]*\{[^}]*max-height:\s*none/.test(css), 'вверх-вниз листается страница');

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  dom.window.close();
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
