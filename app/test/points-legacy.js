/* ============================================================
   Слияние «старых» названий точек и почему точка исчезала из списка.

   Проблема: приложение при запуске объединяет точки с именами вида
   «Косички Керуен», «Гипс Sky», «My Kids · Гипс» с основной точкой
   («Керуен», «Sky», «My Kids»). Происходило это молча: создаёшь пятую
   точку — видишь 5, после перезапуска 4, и непонятно, куда делась.
   Хуже того, слитая точка не помечалась удалённой на сервере, поэтому
   возвращалась при следующей синхронизации.

   Проверяет:
     - слияние переносит продажи, склад, товары и назначения сотрудников;
     - слитая точка помечается удалённой на сервере;
     - legacyPointTarget() называет точку, с которой склеится имя;
     - безопасные имена («Керуен · Уральск») не считаются старыми.

   Запуск: node test/points-legacy.js   (или npm run test:legacy)
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

const SRC = path.join(__dirname, '..', 'src');

let passed = 0;
let failed = 0;
function ok(name, condition, extra) {
  if (condition) { passed++; console.log('  ✓ ' + name + (extra === undefined ? '' : ' — ' + extra)); }
  else { failed++; console.log('  ✗ ' + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra))); }
}

function makeSandbox() {
  const store = {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, isFinite, isNaN, parseInt, parseFloat, Number, String, Array, Object, RegExp, Error, Promise,
    AbortController, TextEncoder, isSecureContext: true,
    crypto: nodeCrypto.webcrypto,
    fetch: function () { return Promise.reject(new Error('нет сети')); },
    localStorage: {
      getItem: (key) => (key in store ? store[key] : null),
      setItem: (key, value) => { store[key] = String(value); },
      removeItem: (key) => { delete store[key]; }
    },
    document: {
      documentElement: { setAttribute() {}, getAttribute() { return null; } },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      visibilityState: 'visible'
    },
    navigator: { userAgent: 'node', onLine: false },
    CustomEvent: function (type, init) { this.type = type; this.detail = (init || {}).detail; }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = function () {};
  sandbox.window.removeEventListener = function () {};
  sandbox.window.dispatchEvent = function () {};
  sandbox.toast = function (text) { sandbox.__toasts.push(text); };
  sandbox.__toasts = [];
  sandbox.__marked = [];
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'api.js'), 'utf8'), sandbox, { filename: 'api.js' });
  vm.runInContext('loadDB();', sandbox);
  // следим за пометками удаления для сервера
  vm.runInContext(
    '(function () { var orig = POS_API.markDeleted;' +
    ' POS_API.markDeleted = function (collection, id) { __marked.push(collection + ":" + id); return orig(collection, id); }; })();',
    sandbox
  );
  return sandbox;
}

const run = (env, code) => vm.runInContext(code, env);
const read = (env, expr) => vm.runInContext(expr, env);

console.log('\n=== Слияние старых названий точек ===');

console.log('\n1. Какие имена считаются «старыми»');
{
  const env = makeSandbox();
  ok('«Косички Керуен» → Керуен', read(env, 'legacyPointTarget("Косички Керуен")') === 'Керуен');
  ok('«Гипс Sky» → Sky', read(env, 'legacyPointTarget("Гипс Sky")') === 'Sky');
  ok('регистр и пробелы не мешают', read(env, 'legacyPointTarget("  косички   керуен ")') === 'Керуен');
  ok('«Керуен · Уральск» — своё имя', read(env, 'legacyPointTarget("Керуен · Уральск")') === null);
  ok('«Уральск. Косички» — своё имя', read(env, 'legacyPointTarget("Уральск. Косички")') === null);
  ok('«Керуен» само на себя не мапится', read(env, 'legacyPointTarget("Керуен")') === null);
}

console.log('\n2. Слияние не теряет данные');
{
  const env = makeSandbox();
  run(env, `
    DB.points = [
      { id: 'p-main', name: 'Керуен', createdAt: 1, updatedAt: 1 },
      { id: 'p-old', name: 'Косички Керуен', createdAt: 1, updatedAt: 1 }
    ];
    DB.stock = [{ id: 's-old', pointId: 'p-old', productId: 'prod-1', qty: 3, baseQty: 3, history: [] }];
    DB.products = [{ id: 'prod-1', name: 'Заколки', pointIds: ['p-old'], updatedAt: 1 }];
    DB.sales = [{ id: 'sale-1', pointId: 'p-old', pointName: 'Косички Керуен', total: 500, updatedAt: 1 }];
    DB.users = [{ id: 'u1', username: 'alina', role: 'seller', pointId: 'p-old', pointIds: ['p-old'] }];
    DB.expenses = []; DB.supplies = [];
    saveDB();
  `);
  const changed = read(env, 'migrateLegacyPointNames()');

  ok('слияние произошло', changed === 1, changed);
  ok('осталась одна точка', read(env, 'DB.points.length') === 1, read(env, 'DB.points.length'));
  ok('это основная точка', read(env, 'DB.points[0].name') === 'Керуен');
  ok('продажа переехала на основную точку', read(env, 'DB.sales[0].pointId') === 'p-main', read(env, 'DB.sales[0].pointId'));
  ok('название точки в продаже обновилось', read(env, 'DB.sales[0].pointName') === 'Керуен');
  ok('склад переехал', read(env, 'DB.stock[0].pointId') === 'p-main', read(env, 'DB.stock[0].pointId'));
  ok('остаток сохранился', read(env, 'DB.stock[0].qty') === 3, read(env, 'DB.stock[0].qty'));
  ok('товар привязан к основной точке', read(env, 'DB.products[0].pointIds.join()') === 'p-main');
  ok('сотрудник остался на точке', read(env, 'DB.users[0].pointIds.join()') === 'p-main', read(env, 'DB.users[0].pointIds'));
  ok('без дублей в списке точек сотрудника', read(env, 'DB.users[0].pointIds.length') === 1);
}

console.log('\n3. Слитая точка не возвращается с сервера');
{
  const env = makeSandbox();
  run(env, `
    DB.points = [
      { id: 'p-main', name: 'Sky', createdAt: 1, updatedAt: 1 },
      { id: 'p-old', name: 'Гипс Sky', createdAt: 1, updatedAt: 1 }
    ];
    DB.stock = []; DB.products = []; DB.sales = []; DB.users = []; DB.expenses = []; DB.supplies = [];
  `);
  run(env, 'migrateLegacyPointNames()');
  ok('удаление помечено для сервера', read(env, '__marked.join()') === 'points:p-old', read(env, '__marked.join()'));

  run(env, `
    DB.points = [
      { id: 'p-main', name: 'My Kids', createdAt: 1, updatedAt: 1 },
      { id: 'p-old', name: 'My Kids · Гипс', createdAt: 1, updatedAt: 1 }
    ];
  `);
  run(env, 'migrateLegacyPointNames()');
  ok('вторая слитая точка тоже помечена', read(env, '__marked.join()') === 'points:p-old,points:p-old', read(env, '__marked.join()'));
}

console.log('\n4. О слиянии сообщается, а не молчит');
{
  const env = makeSandbox();
  run(env, `
    DB.points = [
      { id: 'p-main', name: 'Керуен', createdAt: 1, updatedAt: 1 },
      { id: 'p-old', name: 'Аквагрим Керуен', createdAt: 1, updatedAt: 1 }
    ];
    DB.stock = []; DB.products = []; DB.sales = []; DB.users = []; DB.expenses = []; DB.supplies = [];
  `);
  run(env, 'migrateLegacyPointNames()');
  const toasts = read(env, '__toasts');
  ok('показано уведомление', toasts.length === 1, toasts);
  ok('в нём видно, что с чем слили', String(toasts[0] || '').indexOf('«Аквагрим Керуен» → «Керуен»') !== -1, toasts[0]);
}

console.log('\n5. Если сливать нечего — тишина');
{
  const env = makeSandbox();
  run(env, `
    DB.points = [
      { id: 'p1', name: 'Аквагрим', createdAt: 1, updatedAt: 1 },
      { id: 'p2', name: 'Скай. Гипс', createdAt: 1, updatedAt: 1 },
      { id: 'p3', name: 'Скай. Косички', createdAt: 1, updatedAt: 1 },
      { id: 'p4', name: 'Уральск. Гипс', createdAt: 1, updatedAt: 1 },
      { id: 'p5', name: 'Уральск. Косички', createdAt: 1, updatedAt: 1 }
    ];
    DB.stock = []; DB.products = []; DB.sales = []; DB.users = []; DB.expenses = []; DB.supplies = [];
  `);
  const changed = read(env, 'migrateLegacyPointNames()');
  ok('пять точек остались пятью', changed === 0 && read(env, 'DB.points.length') === 5, read(env, 'DB.points.length'));
  ok('уведомлений нет', read(env, '__toasts').length === 0);
  ok('ничего не помечено удалённым', read(env, '__marked').length === 0);
}

console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
process.exit(failed ? 1 : 0);
