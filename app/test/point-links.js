/**
 * Починка привязки товаров к точкам (repairPointLinks).
 *
 * Из-за неё продавец «не видит остатков»: товар остался привязан только
 * к точке, которой больше нет в базе, и пропадает на всех живых точках.
 *
 * Проверяем:
 *  1. ссылки на несуществующие точки убираются;
 *  2. точка из складской строки добавляется (там товар точно есть);
 *  3. живые привязки не трогаются, лишних не появляется;
 *  4. товары без изменений не переписываются (updatedAt не скачет);
 *  5. сводка по точкам считает строки, штуки и товары.
 *
 * Запуск: node test/point-links.js   (из каталога app/)
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let ok = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

const storage = {};
const sandbox = {
  console,
  document: {
    addEventListener() {}, querySelector() { return null; }, readyState: 'complete',
    createElement() { return { getContext() { return null; }, toDataURL() { return 'data:,x'; } }; }
  },
  localStorage: {
    getItem(k) { return storage[k] === undefined ? null : storage[k]; },
    setItem(k, v) { storage[k] = String(v); saves++; },
    removeItem(k) { delete storage[k]; }
  },
  navigator: { onLine: true, userAgent: 'node' },
  location: { hash: '', protocol: 'https:', origin: 'https://pos.test', href: 'https://pos.test/' },
  CustomEvent: function (type, opts) { this.type = type; this.detail = opts && opts.detail; },
  Blob: function (parts) { this.size = String(parts[0] || '').length; },
  setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error
};
let saves = 0;
sandbox.window = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });

const ALIVE_A = 'point-a';
const ALIVE_B = 'point-b';
const DEAD = 'point-deleted';

sandbox.DB = {
  version: 1,
  users: [], categories: [], products: [], stock: [], sales: [], supplies: [],
  saleChanges: [], expenses: [], time: [], stockChecks: [], settings: {}, session: null,
  points: [{ id: ALIVE_A, name: 'Гипс • Skay' }, { id: ALIVE_B, name: 'Косички • Керуен' }],
  products: [
    // привязан к удалённой точке, но остаток лежит на живой → должен получить живую
    { id: 'p1', name: 'Наклейка на лицо', pointIds: [DEAD], updatedAt: 1 },
    // живые привязки остаются как есть
    { id: 'p2', name: 'Косички', pointIds: [ALIVE_A, ALIVE_B], updatedAt: 2 },
    // остаток на второй живой точке → добавится вторая, первая сохранится
    { id: 'p3', name: 'Хвостики', pointIds: [ALIVE_A], updatedAt: 3 },
    // нет привязок и нет остатков — не трогаем
    { id: 'p4', name: 'Фонарик', updatedAt: 4 },
    // только мёртвая точка, остатков нет — станет пустым
    { id: 'p5', name: 'Браслет', pointIds: [DEAD], updatedAt: 5 }
  ],
  stock: [
    { id: 's1', pointId: ALIVE_A, productId: 'p1', qty: 10, updatedAt: 10 },
    { id: 's2', pointId: ALIVE_B, productId: 'p3', qty: 4, updatedAt: 11 },
    { id: 's3', pointId: DEAD, productId: 'p2', qty: 7, updatedAt: 12 }   // строка удалённой точки игнорируется
  ]
};

const result = vm.runInContext('repairPointLinks()', sandbox);
const byId = {};
sandbox.DB.products.forEach(p => { byId[p.id] = p; });

check('товар с остатком получил живую точку', JSON.stringify(byId.p1.pointIds) === JSON.stringify([ALIVE_A]));
check('мёртвая ссылка убрана', byId.p1.pointIds.indexOf(DEAD) === -1);
check('живые привязки не тронуты', JSON.stringify(byId.p2.pointIds) === JSON.stringify([ALIVE_A, ALIVE_B]));
check('точка из складской строки добавлена', byId.p3.pointIds.indexOf(ALIVE_B) !== -1 && byId.p3.pointIds.length === 2);
check('товар без данных не переписан', byId.p4.pointIds === undefined && byId.p4.updatedAt === 4 && !byId.p4.pointIds);
check('мёртвая привязка убрана и у товара без остатка', !byId.p5.pointIds || byId.p5.pointIds.length === 0);
check('счётчики верные', result.fixed === 3, JSON.stringify(result));
check('после правки база сохранена', saves >= 1, 'записей в хранилище: ' + saves);
check('повторный прогон ничего не меняет', (() => {
  const again = vm.runInContext('repairPointLinks()', sandbox);
  return again.fixed === 0 && again.added === 0 && again.dropped === 0;
})());
check('строки удалённых точек не добавляются как привязки', byId.p2.pointIds.indexOf(DEAD) === -1);

const summary = vm.runInContext('pointStockSummary()', sandbox);
const sumA = summary.filter(r => r.id === ALIVE_A)[0];
const sumB = summary.filter(r => r.id === ALIVE_B)[0];
check('сводка: точка A — 1 строка / 10 шт', sumA.rows === 1 && sumA.qty === 10, JSON.stringify(sumA));
check('сводка: у точки B есть товары', sumB.rows === 1 && sumB.qty === 4 && sumB.products >= 2);

/* ---------- товар не может «открепиться» и пропасть ---------- */

const DB2 = {
  version: 1,
  users: [], categories: [], sales: [], supplies: [], saleChanges: [], expenses: [],
  time: [], stockChecks: [], settings: {}, session: null,
  points: [{ id: ALIVE_A, name: 'Гипс • Skay' }, { id: ALIVE_B, name: 'Косички • Керуен' }],
  products: [
    { id: 'a', name: 'Привязан', pointIds: [ALIVE_A] },
    { id: 'b', name: 'Только остаток', pointIds: [] },              // привязку потеряли, остаток есть
    { id: 'c', name: 'Без привязки вовсе' },                        // старый товар
    { id: 'd', name: 'Привязан к другой', pointIds: [ALIVE_B] },
    { id: 'e', name: 'Ссылка на удалённую', pointIds: [DEAD] }
  ],
  stock: [
    { id: 'x1', pointId: ALIVE_A, productId: 'b', qty: 5 },
    { id: 'x2', pointId: ALIVE_A, productId: 'd', qty: 2 }
  ]
};
sandbox.DB = DB2;

const atA = vm.runInContext('productsForPoint(' + JSON.stringify(ALIVE_A) + ').map(function (p) { return p.id; })', sandbox).sort();
check('на точке: привязанный товар виден', atA.indexOf('a') !== -1);
check('на точке: товар без привязки, но с остатком — виден', atA.indexOf('b') !== -1);
check('на точке: товар без привязки вовсе — виден', atA.indexOf('c') !== -1);
check('на точке: товар с остатком на этой точке — виден', atA.indexOf('d') !== -1);
check('на точке: товар только с удалённой привязкой скрыт', atA.indexOf('e') === -1);
const bA = vm.runInContext('productsForPoint(' + JSON.stringify(ALIVE_B) + ').map(function (p) { return p.id; })', sandbox).sort();
check('на другой точке: привязанный виден', bA.indexOf('d') !== -1);
check('на другой точке: чужой остаток не подтягивает товар', bA.indexOf('b') === -1);

// привязка восстанавливается при изменении остатка и не дублируется
const linked = vm.runInContext('ensureProductPointLink("b", ' + JSON.stringify(ALIVE_A) + ')', sandbox);
const b = sandbox.DB.products.filter(p => p.id === 'b')[0];
check('потерянная привязка восстановлена', linked === true && b.pointIds.indexOf(ALIVE_A) !== -1);
check('повтор ничего не добавляет', vm.runInContext('ensureProductPointLink("b", ' + JSON.stringify(ALIVE_A) + ')', sandbox) === false && b.pointIds.length === 1);
const linked2 = vm.runInContext('ensureProductPointLink("b", ' + JSON.stringify(ALIVE_B) + ')', sandbox);
check('вторая точка привязалась', linked2 === true && b.pointIds.length === 2);
check('дублей нет', vm.runInContext('ensureProductPointLink("b", ' + JSON.stringify(ALIVE_B) + ')', sandbox) === false && b.pointIds.length === 2);

// остаток на новой точке сам привязывает товар
vm.runInContext('stockApply(' + JSON.stringify(ALIVE_B) + ', "e", 3, { note: "поставка" })', sandbox);
const e = sandbox.DB.products.filter(p => p.id === 'e')[0];
check('поставка привязала товар к точке', e.pointIds.indexOf(ALIVE_B) !== -1);

console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
if (fail) process.exit(1);
