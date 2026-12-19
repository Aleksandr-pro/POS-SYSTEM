/**
 * «Выровняла остатки — у продавца старые цифры».
 *
 * Симптом: владелец меняет остаток (Точки продаж → Склад → «Остаток»), у него
 * цифры новые, у продавца — старые, и так не проходит никогда.
 *
 * Причина: строка склада — это журнал движений, а сервер писал её ЦЕЛИКОМ
 * («кто последний, тот и прав»). Стоило продавцу продать хоть одну штуку этого
 * товара до того, как до него доехала правка, — её запись, где правки нет,
 * но updatedAt новее, затирала правку на сервере. У владельца она оставалась
 * на устройстве, поэтому он видел «всё ровно», а продавец — старые числа.
 *
 * Тест держит два правила сервера рядом:
 *   • «как было» — перезапись целиком → числа расходятся (19 против 14);
 *   • «как стало» — слияние журналов из worker.js → сходятся на 14.
 *
 * Запуск: cd app && node test/stock-sync-level.js
 */
const fs = require('fs');
const os = require('os');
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

/* ---------- серверная логика из worker.js (без копипасты) ---------- */
async function loadWorker() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
  // экспортируем только то, что реально есть в файле: иначе отсутствие слияния
  // упадёт не «красной проверкой», а синтаксической ошибкой импорта
  const names = ['mergeStockRecord', 'stockFingerprint', 'stockMoveKey']
    .filter(name => new RegExp('function ' + name + '\\s*\\(').test(src));
  const modPath = path.join(os.tmpdir(), 'pos-worker-stock-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + (names.length ? '\nexport { ' + names.join(', ') + ' };\n' : '\n'));
  const mod = await import('file://' + modPath);
  return mod;
}

const T0 = Date.now() - 3 * 3600 * 1000;

function startRow() {
  return {
    id: 'st1', pointId: 'p1', productId: 'pr1', qty: 20, baseQty: 0, updatedAt: T0,
    history: [{ at: T0, delta: 20, qtyAfter: 20, note: 'Приход', kind: 'supply', by: 'Владелец' }]
  };
}

function dbFor(sessionUserId, row) {
  const d = new Date();
  const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_1', username: 's1', fullName: 'Гүлнар', role: 'seller', pointIds: ['p1'], createdAt: 2 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 1500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [row], supplies: [], saleChanges: [], expenses: [],
    time: [{ id: 't1', userId: 'u_1', date: key, arriveAt: T0, arriveGeo: null, leaveAt: null, leaveGeo: null, updatedAt: T0 }],
    stockChecks: [], settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: sessionUserId, pointId: 'p1', at: Date.now() }
  };
}

async function device(sessionUserId) {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/stock', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(dbFor(sessionUserId, startRow())));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = function () {};
    }
  });
  await wait(1700);
  return dom.window;
}

/* ---------- сервер-двойник ---------- */
function makeServer() {
  return { stock: { st1: { data: startRow(), updated_at: T0 } } };
}
/** как было: запись целиком, кто последний — тот и прав */
function pushOverwrite(server, record) {
  const cur = server.stock[record.id];
  const stamp = Number(record.updatedAt) || 0;
  if (!cur || stamp >= cur.updated_at) {
    server.stock[record.id] = { data: JSON.parse(JSON.stringify(record)), updated_at: stamp };
    return 'замена';
  }
  return 'отказ';
}
/** как стало в worker.js: слияние журналов, серверная отметка времени */
function pushMerge(server, record, mergeStockRecord, stockFingerprint) {
  const cur = server.stock[record.id];
  if (!cur) {
    server.stock[record.id] = { data: JSON.parse(JSON.stringify(record)), updated_at: Number(record.updatedAt) || 0 };
    return 'вставка';
  }
  const merged = mergeStockRecord(cur.data, record);
  const changed = stockFingerprint(merged) !== stockFingerprint(cur.data);
  if (changed) {
    merged.updatedAt = Math.max(Number(cur.data.updatedAt) || 0, Number(record.updatedAt) || 0);
    server.stock[record.id] = { data: merged, updated_at: Date.now() };
    return 'слияние';
  }
  return 'без изменений';
}
function pull(server, id) {
  const rec = server.stock[id];
  return JSON.parse(JSON.stringify(rec.data));
}

(async () => {
  const W = await loadWorker();
  console.log('\n=== Склад: правка владельца доходит до продавца ===');

  ok('в worker.js есть слияние склада', typeof W.mergeStockRecord === 'function');
  ok('в worker.js есть отпечаток строки склада', typeof W.stockFingerprint === 'function');
  if (typeof W.mergeStockRecord !== 'function') {
    console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
    process.exit(1);
  }

  /* ---------- 1. слияние на сервере совпадает с клиентским ---------- */
  const A0 = await device('u_a');
  const B0 = await device('u_1');
  const cases = [
    [startRow(), Object.assign(startRow(), { qty: 15, updatedAt: T0 + 60000, history: startRow().history.concat([{ at: T0 + 60000, delta: -5, qtyAfter: 15, note: 'Правка остатка в таблице', kind: 'manual', by: 'Владелец' }]) })],
    [Object.assign(startRow(), { qty: 19, updatedAt: T0 + 90000 }), startRow()],
    [startRow(), Object.assign(startRow(), { baseQty: 18, baseAt: T0 + 1, history: [] })]
  ];
  let same = true;
  cases.forEach(function (pair, i) {
    const srv = W.mergeStockRecord(JSON.parse(JSON.stringify(pair[0])), JSON.parse(JSON.stringify(pair[1])));
    const cli = A0.mergeStockRows(JSON.parse(JSON.stringify(pair[0])), JSON.parse(JSON.stringify(pair[1])));
    if (srv.qty !== cli.qty || srv.baseQty !== cli.baseQty || (srv.history || []).length !== (cli.history || []).length) {
      same = false;
      console.log('   случай ' + (i + 1) + ': сервер ' + srv.qty + '/' + srv.baseQty + '/' + (srv.history || []).length +
        ', клиент ' + cli.qty + '/' + cli.baseQty + '/' + (cli.history || []).length);
    }
  });
  ok('слияние на сервере считает так же, как на клиенте', same, '3 случая');

  /* ---------- 2. сценарий с двух устройств ---------- */
  const adminWin = A0;
  const sellerWin = B0;
  const admin = adminWin.DB.users.find(u => u.id === 'u_a');
  const res = adminWin.setStockQty('p1', 'pr1', 15, 'Правка остатка в таблице', admin);
  const rowAdmin = JSON.parse(JSON.stringify(adminWin.DB.stock[0]));
  ok('владелец выровнял остаток 20 → 15', rowAdmin.qty === 15, 'qty ' + rowAdmin.qty);
  const hasFix = (rowAdmin.history || []).some(h => /Правка остатка в таблице/.test(h.note || ''));
  ok('правка записана в журнал склада', hasFix);

  // продавец в это время продаёт — её копия строки правки ещё не видела
  sellerWin.stockApply('p1', 'pr1', -1, { kind: 'sale', saleId: 'sale_1', at: Date.now(), by: 'Гүлнар', note: 'Продажа' });
  sellerWin.saveDB();
  const rowSeller = JSON.parse(JSON.stringify(sellerWin.DB.stock[0]));
  ok('продавец продал 1 шт (20 → 19)', rowSeller.qty === 19, 'qty ' + rowSeller.qty);

  // «как было»: обе отправки — целиком, побеждает последняя
  const oldServer = makeServer();
  pushOverwrite(oldServer, rowAdmin);
  pushOverwrite(oldServer, rowSeller);
  const oldForSeller = sellerWin.mergeStockRows(JSON.parse(JSON.stringify(rowSeller)), pull(oldServer, 'st1'));
  ok('раньше: после продажи правка исчезала с сервера', oldForSeller.qty === 19, 'у продавца осталось ' + oldForSeller.qty + ' вместо 14');

  // «как стало»: сервер сливает журналы
  const server = makeServer();
  ok('владелец отправил правку — на сервере слияние', pushMerge(server, rowAdmin, W.mergeStockRecord, W.stockFingerprint) === 'слияние');
  ok('правка владельца на сервере после его отправки', pull(server, 'st1').qty === 15, 'qty ' + pull(server, 'st1').qty);

  const afterSellerPush = pushMerge(server, rowSeller, W.mergeStockRecord, W.stockFingerprint);
  ok('продавец отправила продажу — на сервере снова слияние', afterSellerPush === 'слияние', afterSellerPush);
  const onServer = pull(server, 'st1');
  const fixOnServer = (onServer.history || []).some(h => /Правка остатка в таблице/.test(h.note || ''));
  ok('правка владельца НЕ потерялась на сервере', fixOnServer);
  ok('на сервере правильный остаток 14', onServer.qty === 14, 'qty ' + onServer.qty);

  const sellerAfter = sellerWin.mergeStockRows(JSON.parse(JSON.stringify(rowSeller)), pull(server, 'st1'));
  ok('продавец увидел 14 после обмена', sellerAfter.qty === 14, 'qty ' + sellerAfter.qty);

  const adminAfter = adminWin.mergeStockRows(JSON.parse(JSON.stringify(rowAdmin)), pull(server, 'st1'));
  ok('у владельца тоже 14 (ничего не задвоилось)', adminAfter.qty === 14, 'qty ' + adminAfter.qty);

  const repeat = pushMerge(server, rowSeller, W.mergeStockRecord, W.stockFingerprint);
  ok('повторная отправка той же записи ничего не меняет (не тратим записи)', repeat === 'без изменений', repeat);

  /* ---------- 3. часы устройства отстают: правка всё равно доезжает ---------- */
  const skewed = makeServer();
  pushMerge(skewed, Object.assign({}, startRow(), { updatedAt: T0 + 5 * 60 * 1000 }), W.mergeStockRecord, W.stockFingerprint); // чужая запись «новее»
  const oldClock = Object.assign({}, startRow(), {
    qty: 12, updatedAt: T0 + 60 * 1000,   // часы владельца отстают на 4 минуты
    history: startRow().history.concat([{ at: T0 + 60 * 1000, delta: -8, qtyAfter: 12, note: 'Правка остатка в таблице', kind: 'manual', by: 'Владелец' }])
  });
  const skewRes = pushMerge(skewed, oldClock, W.mergeStockRecord, W.stockFingerprint);
  ok('при отстающих часах правка всё равно применяется', skewRes === 'слияние', skewRes);
  ok('и остаток сходится к 12', pull(skewed, 'st1').qty === 12, 'qty ' + pull(skewed, 'st1').qty);

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
