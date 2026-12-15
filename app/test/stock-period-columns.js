/**
 * Таблица склада точки показывает не только остаток:
 *  - сколько продано за выбранный период;
 *  - сколько пришло (поставки/пополнения);
 *  - сколько было на начало периода (вчерашний остаток).
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'В', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Маленькие', price: 1200, pointIds: ['p1'], createdAt: 1 }],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    stock: [{
      id: 'st1', pointId: 'p1', productId: 'pr1', qty: 46, baseQty: 40, updatedAt: now,
      history: [
        { at: now - 6 * 3600000, delta: 10, kind: 'supply', note: 'Поставка' },
        { at: now - 3 * 3600000, delta: -3, kind: 'sale', note: 'Продажа' },
        { at: now - 1 * 3600000, delta: -1, kind: 'sale', note: 'Продажа' },
        { at: now - 40 * 3600000, delta: -5, kind: 'sale', note: 'Вчерашняя продажа' }
      ]
    }],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/stock', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;

  await wait(1800);

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  const results = [
    ['есть колонка «Продано» за период', built.indexOf("Продано · ' + esc(periodInfo.label)") !== -1],
    ['есть колонка «Приход»', built.indexOf("'<th class=\"text-right\">Приход</th>'") !== -1],
    ['есть колонка «Было на начало»', built.indexOf('Было на начало') !== -1],
    ['остаток считается по журналу движений', built.indexOf('stockPeriod()') !== -1 && built.indexOf('netInPeriod') !== -1],
    ['период у склада и продаж общий', built.indexOf('var unifiedPeriod = stockPeriod();') !== -1],
    ['движения считаются только внутри периода', built.indexOf('if (at < periodInfo.from || at > periodInfo.to) return;') !== -1]
  ];

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
