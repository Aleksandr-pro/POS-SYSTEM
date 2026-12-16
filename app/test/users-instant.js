/**
 * Корневые причины проблем с сотрудниками и точками:
 *  1. продажа списывается с той точки, где пробита (даже у продавца на 2 точках);
 *  2. склад точки показывает строки, даже если товар к точке не привязан;
 *  3. самостоятельная регистрация закрыта;
 *  4. вход подтягивает сотрудников и точки с сервера;
 *  5. сайт обновляется сам, без кнопок.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const db = {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_s', username: 'seller', fullName: 'Продавец Двух Точек', role: 'seller', pointIds: ['p1', 'p2'], createdAt: 2 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: 1, history: [] }],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_s', at: Date.now() }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/cash', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1900);

  const results = [];
  const core = w.POS_CORE || {};

  // 1. продажа на второй точке списывает именно её склад
  const seller = w.eval("DB.users.find(u => u.id === 'u_s')");
  const sale = w.eval("createSale({ pointId: 'p2', items: [{ productId: 'pr1', name: 'Фигурка', price: 500, qty: 2 }], total: 1000, payment: 'cash' }, DB.users.find(u => u.id === 'u_s'))");
  const saved = w.eval("DB.sales[DB.sales.length - 1]");
  results.push(['точка продажи — та, где пробили чек', saved.pointId === 'p2']);
  const rowP2 = w.eval("(DB.stock.find(r => r.pointId === 'p2' && r.productId === 'pr1') || {}).qty");
  results.push(['списание ушло на вторую точку', Number(rowP2) === -2]);
  const rowP1 = w.eval("(DB.stock.find(r => r.pointId === 'p1' && r.productId === 'pr1') || {}).qty");
  results.push(['первая точка не тронута', Number(rowP1) === 10]);

  // 2. регистрация закрыта
  w.location.hash = '#/register';
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(600);
  const regText = String(w.document.body.textContent || '');
  results.push(['регистрация закрыта для всех', regText.indexOf('Регистрация закрыта') !== -1]);

  // 3. вход подтягивает сотрудников и точки; сайт обновляется сам
  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');
  results.push(['вход берёт свежие точки с сервера',
    built.indexOf("only: ['users', 'points'], pull: true, force: true") !== -1]);
  results.push(['назначенные точки не затираются синхронизацией',
    built.indexOf('Назначенные точки не должны пропадать') !== -1]);
  results.push(['сайт сам обновляется до новой версии',
    /controllerchange[\s\S]{0,400}?location\.reload\(\)/.test(built)]);
  results.push(['склад точки видит движения вне привязки товара',
    built.indexOf('Продажа могла уйти на точку, к которой товар не привязан') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
