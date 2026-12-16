/**
 * Предохранители отрисовки и защита от «кривых» данных.
 * node test/pages-guards.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
const srcDir = path.join(__dirname, '..', 'src');

let pass = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; return; }
  fails.push(name + (extra ? ' :: ' + extra : ''));
}

function read(f) { return fs.readFileSync(path.join(srcDir, f), 'utf8'); }

(async function () {
  /* ---------- 1. Причина падения «Точки продаж → Склад» ---------- */
  check('в stockPeriod нет вызова .getTime() у startOfDay',
    !/startOfDay\([^)]*\)\.getTime\(\)/.test(read('pages-stock.js')));
  check('в stockPeriod нет вызова .getTime() у endOfDay',
    !/endOfDay\([^)]*\)\.getTime\(\)/.test(read('pages-stock.js')));
  check('период склада обёрнут в try/catch', /function stockPeriod\(\)[\s\S]{0,400}?try \{/.test(read('pages-stock.js')));

  const db = {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }, null, 'мусор'],
    users: [{ id: 'u1', username: 'a', fullName: 'A', role: 'admin', pointIds: ['p1'] }],
    categories: [], products: [{ id: 'pr1', name: 'Гипс', price: 100, pointIds: 'p1' }],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 5, history: 'мусор' }],
    supplies: [], sales: [{ id: 's1', total: '1000', items: 'мусор', createdAt: Date.now() }],
    saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { importedRanges: 'мусор' }, session: { userId: 'u1', at: Date.now() }
  };

  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/points',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
    }
  });
  const w = dom.window;
  await new Promise((r) => setTimeout(r, 1600));

  /* ---------- 2. Данные: мусор убран, настоящие записи целы ---------- */
  check('null-запись в точках не дошла до DB', w.DB.points.length === 1);
  check('настоящая точка на месте', w.DB.points[0] && w.DB.points[0].name === 'Керуен');
  check('items-строка превращена в массив', Array.isArray(w.DB.sales[0].items));
  check('total из строки стал числом', w.DB.sales[0].total === 1000);
  check('pointIds из строки стал массивом', Array.isArray(w.DB.products[0].pointIds) && w.DB.products[0].pointIds[0] === 'p1');
  check('history-строка стала массивом', Array.isArray(w.DB.stock[0].history));
  check('импортированные диапазоны — массив', Array.isArray(w.DB.settings.importedRanges));

  /* ---------- 3. Предохранитель блока ---------- */
  check('guardBlock есть', typeof w.guardBlock === 'function');
  check('inlineErrorHtml есть', typeof w.inlineErrorHtml === 'function');
  const box = w.document.createElement('div');
  w.document.body.appendChild(box);
  const res = w.guardBlock('Тестовый блок', function () { throw new Error('сломалось намеренно'); }, box);
  check('guardBlock вернул null вместо исключения', res === null);
  check('плашка появилась в блоке', box.innerHTML.indexOf('Не удалось показать: Тестовый блок') !== -1);
  check('причина видна в плашке', box.innerHTML.indexOf('сломалось намеренно') !== -1);
  const blocks = w.PosSafety.all().filter((e) => e.kind === 'block');
  check('сбой блока записан в Проверку', blocks.length === 1 && blocks[0].message.indexOf('Тестовый блок') !== -1);
  let threw = false;
  try { w.guardBlock('Без плашки', function () { throw new Error('x'); }); } catch (e) { threw = true; }
  check('guardBlock не пропускает исключение наружу', !threw);

  /* ---------- 4. Canvas без 2D-контекста не роняет страницу ---------- */
  const canvas = w.document.createElement('canvas');
  w.document.body.appendChild(canvas);
  let canvasThrew = false;
  try {
    w.drawLineChart(canvas, [{ label: 'пн', value: 100 }], {});
    w.drawDonut(canvas, [{ label: 'нал', value: 50 }], 'Итог', '50 ₸');
  } catch (e) { canvasThrew = true; }
  check('графики без canvas не бросают исключение', !canvasThrew);

  /* ---------- 5. Страница «Точки продаж» и вкладка склада ---------- */
  const pointsPage = (w.document.getElementById('pageRoot').textContent || '').replace(/\s+/g, ' ');
  check('раздел «Точки продаж» открылся', pointsPage.indexOf('Точки продаж') !== -1);
  check('нет плашки сбоя', pointsPage.indexOf('Не удалось показать') === -1);
  // период склада за «сегодня» считается без исключения
  let periodThrew = false;
  try {
    const page = w.document.querySelector('[data-tab="stock"]');
    if (page) page.click();
  } catch (e) { periodThrew = true; }
  await new Promise((r) => setTimeout(r, 400));
  const stockText = (w.document.getElementById('pageRoot').textContent || '').replace(/\s+/g, ' ');
  check('вкладка «Склад» точки не падает', !periodThrew && stockText.indexOf('Не удалось показать') === -1);
  check('таблица склада показала товар', stockText.indexOf('Гипс') !== -1, stockText.slice(0, 120));

  /* ---------- 6. Экран ошибки раздела говорит по-человечески ---------- */
  const mainSrc = read('main.js');
  check('экран ошибки не называется «Не удалось открыть раздел»', mainSrc.indexOf('Не удалось открыть раздел') === -1);
  check('в экране ошибки есть причина', /Причина: /.test(mainSrc));
  check('экран ошибки пишет в Проверку', mainSrc.indexOf("PosSafety.record('page'") !== -1);
  check('в экране ошибки есть кнопка «Открыть ещё раз»', mainSrc.indexOf('errRetry') !== -1);

  console.log('Тест: предохранители отрисовки');
  console.log('Проверок: ' + (pass + fails.length) + ', провалов: ' + fails.length);
  fails.forEach((f) => console.log('  ✗ ' + f));
  console.log(fails.length ? 'РЕЗУЛЬТАТ: ЕСТЬ ПРОБЛЕМЫ' : 'РЕЗУЛЬТАТ: OK');
  process.exit(fails.length ? 1 : 0);
})();
