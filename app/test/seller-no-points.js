/**
 * Продавец без назначенных точек не должен видеть пустые экраны.
 * Показ — все точки и товары; данные в базе не меняются.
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
      { id: 'u_x', username: 's1', fullName: 'Продавец Без Точек', role: 'seller', createdAt: 2 },
      { id: 'u_y', username: 's2', fullName: 'Продавец Со Старой Точкой', role: 'seller', pointIds: ['gone'], createdAt: 3 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Фигурка', price: 500, createdAt: 1 },
      { id: 'pr2', name: 'Статуэтка', price: 900, pointIds: ['gone'], createdAt: 2 },
      { id: 'pr3', name: 'Только Скай', price: 300, pointIds: ['p2'], createdAt: 3 }
    ],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_x', at: Date.now() }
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
  const noPoints = w.eval("DB.users.find(u => u.id === 'u_x')");
  const oldPoint = w.eval("DB.users.find(u => u.id === 'u_y')");
  const admin = w.eval("DB.users.find(u => u.id === 'u_a')");

  results.push(['продавец без точек не видит чужих точек', w.userPoints(noPoints).length === 0]);
  results.push(['это распознаётся как «точки не назначены»', w.sellerPointsMissing(noPoints) === true]);
  results.push(['рабочая точка не подставляется', w.activePointId(noPoints) === null]);
  results.push(['чужая точка недоступна', w.userHasPoint(noPoints, 'p2') === false]);
  results.push(['товары без привязки видны', w.productsForPoint('p1').some(p => p.id === 'pr1')]);
  results.push(['товар с удалённой привязкой остаётся скрытым', !w.productsForPoint('p1').some(p => p.id === 'pr2')]);
  results.push(['товар чужой живой точки не подмешивается', !w.productsForPoint('p1').some(p => p.id === 'pr3')]);
  results.push(['у продавца со старой точкой — пусто, без чужих точек', w.userPoints(oldPoint).length === 0]);
  results.push(['админ работает как раньше', w.userPoints(admin).length === 2 && w.sellerPointsMissing(admin) === false]);
  results.push(['назначения в базе не переписаны', w.eval("JSON.stringify(DB.users.find(u => u.id === 'u_x').pointIds || [])") === '[]']);

  const body = String(w.document.body.textContent || '');
  results.push(['вместо пустоты — просьба назначить точку', body.indexOf('Точка не назначена') !== -1]);
  results.push(['чужие товары в кассе не показаны', body.indexOf('Только Скай') === -1]);
  results.push(['есть кнопка «Обновить данные»', body.indexOf('Обновить данные') !== -1]);
  results.push(['показана диагностика назначения', body.indexOf('назначено вам') !== -1]);
  results.push(['вход делает полный снимок при пустой базе',
    fs.readFileSync(__dirname + '/../dist/index.html', 'utf8').indexOf('full: true, pull: true, force: true') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
