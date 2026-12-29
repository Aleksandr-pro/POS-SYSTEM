/* ============================================================
   Проверка сходимости склада и кассы (без браузера, чистый Node).

   Загружает настоящий src/core.js в изолированный контекст с заглушкой
   localStorage и проверяет инварианты:
     - остаток = сумма движений журнала;
     - продано по чекам = списано со склада;
     - отмена/удаление продажи возвращает товар ровно один раз.

   Запуск: node test/stock-ledger.js
   ============================================================ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CORE = path.join(__dirname, '..', 'src', 'core.js');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  \u2713 ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  \u2717 ' + name + (extra ? ' — ' + extra : '')); }
}

/* ---------- песочница с localStorage ---------- */
function makeEnv() {
  const store = {};
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    isFinite,
    isNaN,
    parseInt,
    parseFloat,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    },
    document: { documentElement: { setAttribute() {}, getAttribute() { return null; } }, querySelector() { return null; }, addEventListener() {} },
    navigator: { userAgent: 'node' },
    crypto: undefined
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), sandbox, { filename: 'core.js' });
  return sandbox;
}

function seed(env) {
  env.loadDB();
  const point = { id: 'pt1', name: 'Керуен', address: '', createdAt: Date.now(), updatedAt: Date.now() };
  const product = { id: 'pr1', name: 'Хаги Ваги', price: 1500, categoryId: null, pointIds: ['pt1'], createdAt: Date.now(), updatedAt: Date.now() };
  env.DB.points = [point];
  env.DB.products = [product];
  env.DB.categories = [];
  // baseQty не задаём: как в старых данных — его восстановит migrateStockLedger()
  env.DB.stock = [{ id: 'st1', pointId: 'pt1', productId: 'pr1', qty: 1, updatedAt: Date.now(), history: [] }];
  env.DB.sales = [];
  env.DB.supplies = [];
  env.DB.expenses = [];
  env.DB.time = [];
  env.saveDB();
  env.migrateStockLedger();   // как в initCore(): входящий остаток в журнал
  return { point, product };
}

const ACTOR = { id: 'u1', fullName: 'Админ', role: 'admin' };

function saleArgs(point, product, qty) {
  return {
    pointId: point.id,
    items: [{ productId: product.id, name: product.name, price: product.price, qty }],
    total: product.price * qty,
    payment: 'cash'
  };
}

/* ---------- 1. Продажа двух штук при остатке 1 ---------- */
console.log('\n=== 1. Продано 2 при остатке 1: списание должно быть ровно 2 ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const sale = env.createSale(saleArgs(point, product, 2), ACTOR);
  const row = env.stockRow('pt1', 'pr1');

  ok('остаток стал -1 (честный дефицит)', row.qty === -1, 'qty = ' + row.qty);
  ok('в журнале записано -2', row.history[0].delta === -2, 'delta = ' + row.history[0].delta);
  ok('остаток равен сумме журнала', env.stockBalanceDiff(row) === 0, 'diff = ' + env.stockBalanceDiff(row));
  ok('продажа помечена как списанная', sale.stockDeducted === true);

  const audit = env.stockAudit({ pointId: 'pt1' });
  ok('сверка: продано 2 = списано 2', audit.sold.length === 0,
    audit.sold.length ? JSON.stringify(audit.sold) : 'расхождений нет');
  ok('дефицит виден отдельно', audit.negative.length === 1, 'позиций с минусом: ' + audit.negative.length);
}

/* ---------- 2. Отмена продажи ---------- */
console.log('\n=== 2. Отмена продажи возвращает товар ровно один раз ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const sale = env.createSale(saleArgs(point, product, 2), ACTOR);
  env.cancelSale(sale.id, ACTOR);
  const row = env.stockRow('pt1', 'pr1');

  ok('остаток вернулся к 1', row.qty === 1, 'qty = ' + row.qty);
  ok('журнал сходится с остатком', env.stockBalanceDiff(row) === 0);
  ok('сверка чистая после отмены', env.stockAudit({ pointId: 'pt1' }).ok === true);

  // удаление уже отменённой продажи не должно вернуть товар второй раз
  env.deleteSale(sale.id, true, ACTOR);
  ok('двойного возврата нет', env.stockRow('pt1', 'pr1').qty === 1 || env.stockRow('pt1', 'pr1') === null,
    'qty = ' + (env.stockRow('pt1', 'pr1') ? env.stockRow('pt1', 'pr1').qty : 'строка удалена'));
}

/* ---------- 3. Две продажи подряд ---------- */
console.log('\n=== 3. Две продажи по 1 шт при остатке 1 ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  env.createSale(saleArgs(point, product, 1), ACTOR);
  env.createSale(saleArgs(point, product, 1), ACTOR);
  const row = env.stockRow('pt1', 'pr1');
  const audit = env.stockAudit({ pointId: 'pt1' });
  ok('остаток -1', row.qty === -1, 'qty = ' + row.qty);
  ok('продано 2 = списано 2', audit.sold.length === 0, audit.sold.length ? JSON.stringify(audit.sold) : '');
  ok('в журнале 2 записи', row.history.filter((h) => h.kind === 'sale').length === 2);
}

/* ---------- 4. Поставка и её отмена ---------- */
console.log('\n=== 4. Поставка и отмена поставки ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const supply = env.addSupply({ pointId: 'pt1', items: [{ productId: 'pr1', qty: 5, cost: 700 }] }, ACTOR);
  ok('после поставки остаток 6', env.stockRow('pt1', 'pr1').qty === 6, 'qty = ' + env.stockRow('pt1', 'pr1').qty);
  env.deleteSupply(supply.id, ACTOR);
  const row = env.stockRow('pt1', 'pr1');
  ok('после отмены поставки остаток 1', row.qty === 1, 'qty = ' + row.qty);
  ok('журнал сходится', env.stockBalanceDiff(row) === 0);
  ok('сверка чистая', env.stockAudit({ pointId: 'pt1' }).ok === true);
}

/* ---------- 5. Легаси: продано 2, списано 1 ---------- */
console.log('\n=== 5. Старые данные: продано 2, а со склада списана 1 ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const now = Date.now();
  // как было раньше: в чеке 2 шт, а движение в журнале только на 1
  env.DB.sales.push({
    id: 's-old', code: 'OLD', pointId: 'pt1', pointName: 'Керуен',
    userId: 'u1', userName: 'Продавец',
    items: [{ productId: 'pr1', name: product.name, price: 1500, qty: 2 }],
    total: 3000, payment: 'cash', cashAmount: 3000, qrAmount: 0,
    createdAt: now - 3600000, updatedAt: now - 3600000
  });
  const row = env.stockRow('pt1', 'pr1');
  row.qty = 0;
  row.baseQty = 1;   // входящий остаток 1
  row.history = [{ at: now - 3600000, delta: -1, qtyAfter: 0, note: 'Продажа #OLD', kind: 'sale', saleId: 's-old' }];
  env.saveDB();

  const audit = env.stockAudit({ pointId: 'pt1' });
  ok('расхождение «продано 2 / списано 1» найдено', audit.sold.length === 1,
    audit.sold.length ? JSON.stringify(audit.sold[0]) : 'не найдено');
  ok('разница ровно 1 шт', audit.sold.length === 1 && audit.sold[0].diff === 1);

  const res = env.stockRepair({ pointId: 'pt1' }, ACTOR);
  const after = env.stockAudit({ pointId: 'pt1' });
  ok('починка досписала недостающее', res.adjusted === 1, JSON.stringify({ fixed: res.fixed, adjusted: res.adjusted }));
  ok('после починки сверка чистая', after.ok === true, JSON.stringify({ balance: after.balance.length, sold: after.sold.length }));
  ok('остаток ушёл в дефицит -1 (продали 2 при 1)', env.stockRow('pt1', 'pr1').qty === -1,
    'qty = ' + env.stockRow('pt1', 'pr1').qty);
}

/* ---------- 5b. Прямая порча остатка ---------- */
console.log('\n=== 5b. Остаток изменили в обход журнала ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const row = env.stockRow('pt1', 'pr1');
  row.qty = 7;   // кто-то поменял цифру руками, движения нет
  env.saveDB();

  const audit = env.stockAudit({ pointId: 'pt1' });
  ok('расхождение остатка с журналом найдено', audit.balance.length === 1,
    audit.balance.length ? JSON.stringify(audit.balance[0]) : 'не найдено');

  const res = env.stockRepair({ pointId: 'pt1' }, ACTOR);
  ok('журнал выровнен', res.fixed === 1);
  ok('остаток не изменился (журнал подтянули к нему)', env.stockRow('pt1', 'pr1').qty === 7,
    'qty = ' + env.stockRow('pt1', 'pr1').qty);
  ok('инвариант снова держится', env.stockBalanceDiff(env.stockRow('pt1', 'pr1')) === 0);
}

/* ---------- 6. Длинный журнал не ломает инвариант ---------- */
console.log('\n=== 6. Обрезка журнала сохраняет сумму ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  env.DB.stock = [];
  env.saveDB();
  for (let i = 0; i < 2500; i++) env.stockApply('pt1', 'pr1', 1, { kind: 'supply', note: 'Тест ' + i });
  const row = env.stockRow('pt1', 'pr1');
  ok('остаток 2500', row.qty === 2500, 'qty = ' + row.qty);
  ok('журнал обрезан до лимита', row.history.length === env.STOCK_HISTORY_LIMIT || row.history.length <= 2000,
    'записей: ' + row.history.length);
  ok('сумма сохранена в baseQty', env.stockBalanceDiff(row) === 0,
    'baseQty = ' + row.baseQty + ', diff = ' + env.stockBalanceDiff(row));
}

/* ---------- 7. Удаление продажи с возвратом ---------- */
console.log('\n=== 7. Удаление продажи (без отмены) возвращает товар ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const sale = env.createSale(saleArgs(point, product, 1), ACTOR);
  ok('остаток 0', env.stockRow('pt1', 'pr1').qty === 0, 'qty = ' + env.stockRow('pt1', 'pr1').qty);
  env.deleteSale(sale.id, true, ACTOR);
  const audit = env.stockAudit({ pointId: 'pt1' });
  ok('остаток вернулся к 1', env.stockRow('pt1', 'pr1').qty === 1, 'qty = ' + env.stockRow('pt1', 'pr1').qty);
  ok('сверка чистая: продажи нет, списания нет', audit.ok === true, JSON.stringify({ balance: audit.balance.length, sold: audit.sold.length }));
}

/* ---------- 7b. Ручная продажа за сегодня: отмена и удаление ---------- */
console.log('\n=== 7b. Ручная продажа: двойного возврата нет ===');
{
  const env = makeEnv();
  const { point, product } = seed(env);
  const res = env.createManualSale({
    pointId: 'pt1', at: Date.now() - 60000,
    items: [{ productId: 'pr1', qty: 1, price: 1500 }],
    payment: 'cash', deductStock: true
  }, ACTOR);
  ok('ручная продажа создана', !!res.sale, res.error || '');
  ok('склад списал 1', env.stockRow('pt1', 'pr1').qty === 0, 'qty = ' + env.stockRow('pt1', 'pr1').qty);

  env.cancelSale(res.sale.id, ACTOR);
  ok('после отмены остаток 1', env.stockRow('pt1', 'pr1').qty === 1, 'qty = ' + env.stockRow('pt1', 'pr1').qty);

  env.deleteManualSale(res.sale.id, ACTOR);
  const after = env.stockRow('pt1', 'pr1');
  ok('после удаления остаток не удвоился', !after || after.qty === 1, 'qty = ' + (after ? after.qty : 'нет строки'));
  ok('журнал сходится', !after || env.stockBalanceDiff(after) === 0);
}

/* ---------- 8. Слияние при синхронизации ---------- */
console.log('\n=== 8. Синхронизация: устройство со старым остатком не затирает чужие списания ===');
{
  const env = makeEnv();
  const now = Date.now();
  // телефон A: входящий 5, продал 2 → остаток 3
  const local = {
    id: 'st1', pointId: 'pt1', productId: 'pr1', qty: 3, baseQty: 5, updatedAt: now,
    history: [{ at: now, delta: -2, qtyAfter: 3, note: 'Продажа #A', kind: 'sale', saleId: 'sA' }]
  };
  // телефон B: тот же входящий 5, получил поставку +4, про продажу ещё не знает
  const incoming = {
    id: 'st1', pointId: 'pt1', productId: 'pr1', qty: 9, baseQty: 5, updatedAt: now - 60000,
    history: [{ at: now - 120000, delta: 4, qtyAfter: 9, note: 'Поставка ПB', kind: 'supply', supplyId: 'spB' }]
  };
  const merged = env.mergeStockRows(local, incoming);
  ok('движения объединены', merged.history.length === 2, 'записей: ' + merged.history.length);
  ok('остаток пересчитан из журнала: 5 - 2 + 4 = 7', merged.qty === 7, 'qty = ' + merged.qty);
  ok('журнал сходится с остатком', env.stockBalanceDiff(merged) === 0);

  // повторное слияние тех же данных не должно дублировать движения
  const again = env.mergeStockRows(merged, merged);
  ok('повторное слияние не создаёт дублей', again.history.length === 2 && again.qty === 7,
    'записей: ' + again.history.length + ', qty = ' + again.qty);
}

/* ---------- 9. Реальные сценарии: одинаковый товар в чеке, удаление и отчёт ---------- */
{
  const env = makeEnv(); const {point, product} = seed(env);
  env.setStockQty(point.id, product.id, 10, 'Пересчёт', ACTOR);
  const args = saleArgs(point, product, 2);
  args.items = [{...args.items[0], qty: 1}, {...args.items[0], qty: 1}];
  const sale = env.createSale(args, ACTOR);
  ok('две равные позиции одного товара списываются полностью', env.stockRow(point.id, product.id).qty === 8);
  env.cancelSale(sale.id, ACTOR);
  ok('отмена возвращает обе позиции ровно один раз', env.stockRow(point.id, product.id).qty === 10);
}
{
  const env = makeEnv(); const {point, product} = seed(env);
  env.setStockQty(point.id, product.id, 10, 'Пересчёт', ACTOR);
  const res = env.createManualSale({pointId: point.id, at: Date.now(), items: [{productId: product.id, qty: 2, price: 1500}], payment: 'cash', deductStock: true}, ACTOR);
  const remote = JSON.parse(JSON.stringify(env.stockRow(point.id, product.id)));
  env.deleteManualSale(res.sale.id, ACTOR);
  const deleted = env.stockRow(point.id, product.id);
  ok('удаление ручного чека возвращает остаток локально', deleted.qty === 10);
  const merged = env.mergeStockRows(deleted, remote);
  ok('удалённый ручной чек не списывает повторно при слиянии', merged.qty === 10, 'остаток: ' + merged.qty);
  ok('повторное слияние после удаления не меняет остаток', env.mergeStockRows(merged, remote).qty === 10);
}
{
  const env = makeEnv(); const {point,product} = seed(env);
  const t = env.startOfDay(new Date()) - 3600000;
  const base = {id:'st1', pointId:point.id, productId:product.id, baseQty:10, updatedAt:t};
  const a = {...base, qty:8, history:[{at:t, delta:-2, qtyAfter:8, saleId:'A', kind:'sale'}]};
  const b = {...base, qty:7, history:[{at:t+1, delta:-3, qtyAfter:7, saleId:'B', kind:'sale'}]};
  const merged = env.mergeStockRows(a,b); env.DB.stock = [merged];
  const today = env.dayKey(new Date());
  const report = env.stockPeriodReport(point.id,today,today).rows[0];
  ok('вчерашнее закрытие из двух устройств равно 5, а не старому снимку', report.yesterday===5, 'было: '+report.yesterday);
  ok('нет выдуманной корректировки следующего дня', report.adjust===0, 'коррекция: '+report.adjust);
  ok('последний qtyAfter согласован с итогом после объединения', merged.history[0].qtyAfter === 5);
}

{
  const env = makeEnv(); const {point,product} = seed(env);
  const t = env.startOfDay(new Date()) - 3600000;
  const base = {id:'st1', pointId:point.id, productId:product.id, baseQty:10, updatedAt:t};
  const a = {...base, qty:8, history:[{at:t, delta:-2, qtyAfter:8, saleId:'A', kind:'sale'}]};
  const b = {...base, qty:7, history:[{at:t, delta:-3, qtyAfter:7, saleId:'B', kind:'sale'}]};
  const ab = env.mergeStockRows(a,b), ba = env.mergeStockRows(b,a);
  ok('одновременные движения имеют одинаковый порядок и историю на обоих устройствах', JSON.stringify(ab.history)===JSON.stringify(ba.history));
  // Существующий снимок с корректным итогом, но устаревшим qtyAfter.
  env.DB.stock = [{...base, qty:5, history:[...b.history,...a.history]}];
  const today = env.dayKey(new Date());
  const report = env.stockPeriodReport(point.id,today,today).rows[0];
  ok('отчёт на существующем снимке не использует устаревший qtyAfter', report.yesterday === 5 && report.adjust===0);
}

{
  const env = makeEnv(); const {point,product}=seed(env);
  const row=env.stockRow(point.id, product.id);
  row.updatedAt=Date.now()+3600000;
  const before=row.updatedAt;
  env.stockApply(point.id,product.id,-1,{kind:'sale',saleId:'clock'});
  ok('правка после получения более новой серверной метки остаётся новее метки', row.updatedAt>before);
}
{
  const env = makeEnv(); const {point,product}=seed(env);
  const t=Date.now()-10000;
  const old={id:'legacy',pointId:point.id,productId:product.id,qty:8,history:[{at:t,qtyAfter:8,delta:-2,saleId:'old-sale'}]};
  const modern={...old,baseQty:10,qty:7,history:[...old.history,{at:t+1,qtyAfter:7,delta:-1,saleId:'new-sale'}]};
  const m=env.mergeStockRows(old,modern);
  ok('старый снимок без baseQty не обнуляет входящий остаток',m.qty===7,'остаток: '+m.qty);
}
console.log('\n' + (failed ? '\u2717 Провалено: ' + failed : '\u2713 Все проверки пройдены') + ' (пройдено ' + passed + ')');
process.exit(failed ? 1 : 0);
