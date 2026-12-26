/**
 * Сохранение базы не должно вешать ноутбук.
 *
 * Что проверяем:
 *  1. одно обычное действие сохраняется сразу (данные не ждут таймера);
 *  2. пачка правок в одном действии (пересчёт склада, массовая правка)
 *     пишет базу один-два раза, а не на каждую строку;
 *  3. после пачки в localStorage лежат ВСЕ изменения, а не только первая;
 *  4. одни и те же фото не перезаписываются в IndexedDB на каждое
 *     сохранение (раньше это были сотни мегабайт записи на диск);
 *  5. новое фото всё же попадает в IndexedDB.
 *
 * Запуск: node test/save-batch.js   (из каталога app/)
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

const photo = 'data:image/jpeg;base64,' + 'A'.repeat(2000);

function makeSandbox() {
  const storage = {};
  const photos = new Map();
  const puts = [];                 // сколько раз реально писали в IndexedDB
  let localWrites = 0;

  const sandbox = {
    console,
    document: { addEventListener() {}, querySelector() { return null; }, readyState: 'complete' },
    localStorage: {
      getItem(k) { return storage[k] === undefined ? null : storage[k]; },
      setItem(k, v) { localWrites++; storage[k] = String(v); },
      removeItem(k) { delete storage[k]; }
    },
    navigator: { onLine: false, userAgent: 'node' },
    location: { hash: '', protocol: 'https:', origin: 'https://pos.test', href: 'https://pos.test/' },
    CustomEvent: function (type, opts) { this.type = type; this.detail = opts && opts.detail; },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error
  };
  sandbox.window = sandbox;
  sandbox.PosPhotos = {
    supported: true,
    save(key, value) { puts.push(key); photos.set(key, value); return Promise.resolve(true); },
    get(key) { return Promise.resolve(photos.has(key) ? photos.get(key) : null); },
    remove(key) { photos.delete(key); return Promise.resolve(true); }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });

  sandbox.DB = {
    version: 1,
    users: [{ id: 'u1', username: 'owner', pass: 'x' }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Напитки' }],
    products: Array.from({ length: 40 }, (_, i) => ({
      id: 'pr' + i, name: 'Товар ' + i, price: 100 + i,
      photo: i === 0 ? photo : undefined, updatedAt: 1
    })),
    sales: [
      { id: 's1', total: 500, receipt: photo, updatedAt: 1, createdAt: 1 },
      { id: 's2', total: 300, updatedAt: 1, createdAt: 1 }
    ],
    stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS' },
    session: null
  };

  return {
    sandbox, storage, photos, puts,
    get localWrites() { return localWrites; },
    resetLocalWrites() { localWrites = 0; }
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function readDB(env) {
  const raw = env.storage['poskontrol_db_v1'] || '{}';
  return JSON.parse(raw);
}

(async () => {
  console.log('Сохранение базы: пачки правок и фото');

  // 1. Одиночное действие пишется сразу, без ожидания таймера
  {
    const env = makeSandbox();
    env.resetLocalWrites();
    env.sandbox.DB.settings.companyName = 'Новое имя';
    env.sandbox.saveDB();
    check('одиночное сохранение пишет в localStorage сразу', env.localWrites === 1, 'записей: ' + env.localWrites);
    check('данные одиночного действия на месте', readDB(env).settings.companyName === 'Новое имя');
  }

  // 2. Пачка из 60 сохранений подряд пишет базу один-два раза
  {
    const env = makeSandbox();
    env.resetLocalWrites();
    for (let i = 0; i < 60; i++) {
      env.sandbox.DB.products[i % 40].price = 200 + i;
      env.sandbox.saveDB();
    }
    const writesInBatch = env.localWrites;
    check('пачка 60 правок — не больше 2 записей в localStorage', writesInBatch <= 2, 'записей: ' + writesInBatch);

    await flush();
    const after = env.localWrites;
    check('после пачки база дописана один раз', after <= 3, 'записей всего: ' + after);
    const saved = readDB(env);
    const savedPrices = saved.products.map((p) => p.price);
    const memPrices = env.sandbox.DB.products.map((p) => p.price);
    check('в localStorage попали ВСЕ правки пачки',
      JSON.stringify(savedPrices) === JSON.stringify(memPrices),
      'последняя цена в файле: ' + savedPrices[savedPrices.length - 1]);
  }

  // 3. Отдельные действия (разные задачи) по-прежнему сохраняются каждое
  {
    const env = makeSandbox();
    env.resetLocalWrites();
    env.sandbox.DB.settings.companyName = 'A';
    env.sandbox.saveDB();
    await flush();
    env.sandbox.DB.settings.companyName = 'B';
    env.sandbox.saveDB();
    check('два действия подряд — два сохранения', env.localWrites === 2, 'записей: ' + env.localWrites);
    check('видно последнее действие', readDB(env).settings.companyName === 'B');
  }

  // 4. Фото не перезаписываются в IndexedDB на каждое сохранение
  {
    const env = makeSandbox();
    env.sandbox.saveDB();
    const first = env.puts.length;
    check('новые фото записаны один раз', first === 2, 'записей фото: ' + first);
    for (let i = 0; i < 10; i++) env.sandbox.saveDB();
    check('повторные сохранения не переписывают те же фото',
      env.puts.length === first, 'записей фото всего: ' + env.puts.length);
    check('в localStorage вместо фото — ссылки', (env.storage['poskontrol_db_v1'] || '').indexOf('"idb:') !== -1);
  }

  // 5. Новое фото (например, только что снятый чек) всё же записывается
  {
    const env = makeSandbox();
    env.sandbox.saveDB();
    await flush();                    // действие владельца закончилось
    const before = env.puts.length;
    const newPhoto = 'data:image/jpeg;base64,' + 'B'.repeat(2000);
    env.sandbox.DB.sales.push({ id: 's3', total: 100, receipt: newPhoto, updatedAt: 2, createdAt: 2 });
    env.sandbox.saveDB();
    check('фото новой продажи записано в IndexedDB', env.puts.length === before + 1, 'записей: ' + (env.puts.length - before));
    check('и в базе на него ссылка', (env.storage['poskontrol_db_v1'] || '').indexOf('idb:sales:s3:receipt') !== -1);
  }

  // 6. Пересчёт склада (реальная операция) не сохраняет базу на каждую позицию
  {
    const env = makeSandbox();
    env.sandbox.DB.stock = env.sandbox.DB.products.map((p, i) => ({
      id: 'st' + i, pointId: 'p1', productId: p.id, qty: 10, baseQty: 10, updatedAt: 1, history: []
    }));
    env.resetLocalWrites();
    const entries = env.sandbox.DB.products.map((p) => ({ productId: p.id, qty: 25 }));
    const res = vm.runInContext('stockRecount("p1", ' + JSON.stringify(entries) + ', DB.users[0])', env.sandbox);
    check('пересчёт изменил все позиции', res.changed === 40, 'изменено: ' + res.changed);
    check('пересчёт 40 позиций — не 40 сохранений', env.localWrites <= 2, 'записей: ' + env.localWrites);
    await flush();
    const saved = readDB(env);
    const done = saved.stock.filter((r) => r.qty === 25).length;
    check('после пересчёта в файле новые остатки', done === 40, 'позиций: ' + done);
  }

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
