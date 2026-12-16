/**
 * Фотографии живут в IndexedDB, а не в localStorage.
 *
 * Проверяем главное:
 *  1. в localStorage не попадает ни одного снимка — только короткие ссылки;
 *  2. при загрузке снимки возвращаются в память (интерфейс их видит);
 *  3. база в localStorage после этого укладывается в лимит с большим запасом;
 *  4. освобождение места убирает снимок и из IndexedDB.
 *
 * Запуск: node test/photo-idb.js   (из каталога app/)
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

const photos = new Map();          // наше «IndexedDB»
const removed = [];

function makeSandbox() {
  const storage = {};
  const sandbox = {
    console,
    document: {
      addEventListener() {},
      querySelector() { return null; },
      readyState: 'complete',
      createElement() {
        return {
          getContext() { return { fillRect() {}, drawImage() {} }; },
          toDataURL() { return 'data:image/jpeg;base64,AAA'; }
        };
      }
    },
    localStorage: {
      getItem(k) { return storage[k] === undefined ? null : storage[k]; },
      setItem(k, v) { storage[k] = String(v); },
      removeItem(k) { delete storage[k]; }
    },
    navigator: { onLine: true, userAgent: 'node' },
    location: { hash: '', protocol: 'https:', origin: 'https://pos.test', href: 'https://pos.test/' },
    CustomEvent: function (type, opts) { this.type = type; this.detail = opts && opts.detail; },
    Blob: function (parts) { this.size = String(parts[0] || '').length; },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.PosPhotos = {
    supported: true,
    save(key, value) { photos.set(key, value); return Promise.resolve(true); },
    get(key) { return Promise.resolve(photos.has(key) ? photos.get(key) : null); },
    remove(key) { removed.push(key); photos.delete(key); return Promise.resolve(true); }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  return { sandbox, storage };
}

const photo = 'data:image/jpeg;base64,' + 'A'.repeat(60000);   // ~60 КБ, как реальный чек

(async () => {
  const { sandbox, storage } = makeSandbox();

  sandbox.DB = {
    version: 1,
    users: [{ id: 'u1', username: 'owner', pass: 'x', photo: photo }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Напитки' }],
    products: [
      { id: 'pr1', name: 'Кола', price: 500, photo: photo, updatedAt: 1 },
      { id: 'pr2', name: 'Вода', price: 300, updatedAt: 1 }
    ],
    sales: [
      { id: 's1', total: 500, receipt: photo, updatedAt: 1, createdAt: 1 },
      { id: 's2', total: 300, receipt: photo, updatedAt: 1, createdAt: 1 }
    ],
    stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS' },
    session: null
  };

  sandbox.saveDB();

  const raw = storage['poskontrol_db_v1'] || '';
  check('база записалась в localStorage', raw.length > 0);
  check('снимков в localStorage нет', raw.indexOf('data:image') === -1 && raw.indexOf(';base64,') === -1);
  check('вместо снимков — ссылки idb:', (raw.match(/"idb:/g) || []).length === 4, 'ссылок: ' + (raw.match(/"idb:/g) || []).length);
  check('localStorage занимает меньше 5 КБ', raw.length < 5000, Math.round(raw.length / 1024) + ' КБ');
  check('снимки ушли в IndexedDB', photos.size === 4, 'записей: ' + photos.size);

  // имитируем перезапуск приложения: память пустая, в localStorage — ссылки
  const second = makeSandbox();
  second.storage['poskontrol_db_v1'] = raw;
  second.sandbox.localStorage = {
    getItem(k) { return second.storage[k] === undefined ? null : second.storage[k]; },
    setItem(k, v) { second.storage[k] = String(v); },
    removeItem(k) { delete second.storage[k]; }
  };
  const loaded = vm.runInContext('JSON.parse(localStorage.getItem("poskontrol_db_v1"))', second.sandbox);
  check('после перезапуска в базе ссылки, а не снимки', String(loaded.products[0].photo).indexOf('idb:') === 0);

  second.sandbox.DB = loaded;
  second.sandbox.PosPhotos = {
    supported: true,
    save() { return Promise.resolve(true); },
    get(key) { return Promise.resolve(photos.has(key) ? photos.get(key) : null); },
    remove(key) { removed.push(key); photos.delete(key); return Promise.resolve(true); }
  };
  const restored = await vm.runInContext('hydratePhotos()', second.sandbox);
  check('снимки вернулись в память', restored === 4, 'восстановлено: ' + restored);
  check('фото товара снова доступно интерфейсу', typeof loaded.products[0].photo === 'string' && loaded.products[0].photo.indexOf('data:image') === 0);
  check('фото чека снова доступно интерфейсу', typeof loaded.sales[0].receipt === 'string' && loaded.sales[0].receipt.indexOf('data:image') === 0);

  // освобождение места больше НЕ удаляет снимки: они остаются в IndexedDB,
  // а в базе вместо них — ссылка idb: (иначе фото терялись навсегда)
  const before = photos.size;
  const freed = vm.runInContext('dropPhotosForSpace(false)', second.sandbox);
  check('очистка убрала снимки из самой базы', freed.count === 2, 'записей: ' + freed.count);
  check('очистка сохранила снимки в IndexedDB', photos.size >= before, before + ' → ' + photos.size);
  check('снимок остался в памяти (интерфейс его видит)', typeof loaded.sales[0].receipt === 'string' && loaded.sales[0].receipt.indexOf('data:image') === 0);
  check('фото товаров не тронуты', typeof loaded.products[0].photo === 'string' && loaded.products[0].photo.indexOf('data:image') === 0);

  // без IndexedDB (приватный режим) снимки остаются в базе — терять нельзя
  const third = makeSandbox();
  third.sandbox.PosPhotos = { supported: false, save() { return Promise.resolve(false); }, get() { return Promise.resolve(null); }, remove() { return Promise.resolve(false); } };
  third.sandbox.DB = {
    version: 1, users: [], points: [], categories: [], stock: [], supplies: [], saleChanges: [],
    expenses: [], time: [], stockChecks: [], settings: {}, session: null, sales: [],
    products: [{ id: 'pr1', name: 'Кола', price: 500, photo: photo }]
  };
  third.sandbox.saveDB();
  const rawFallback = third.storage['poskontrol_db_v1'] || '';
  check('без IndexedDB снимок не теряется', rawFallback.indexOf('data:image') !== -1 && rawFallback.indexOf('"idb:') === -1);

  // service worker обязан держать фото-хранилище в офлайн-кеше
  const sw = fs.readFileSync(path.join(__dirname, '..', 'src', 'sw.js'), 'utf8');
  check('фото-хранилище в офлайн-кеше сайта', sw.indexOf("'./photo-store.js'") !== -1);
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  const posPhoto = html.indexOf('photo-store.js');
  const posCore = html.indexOf('src="core.js"');
  check('подключено до core.js', posPhoto !== -1 && posCore !== -1 && posPhoto < posCore);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
