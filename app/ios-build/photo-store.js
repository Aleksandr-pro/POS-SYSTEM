/* ============================================================
   POS Контроль — хранилище фотографий (IndexedDB)
   ------------------------------------------------------------
   Зачем: локальная база приложения живёт в localStorage, а у него
   жёсткий лимит около 5 МБ на всё приложение. Фотографии чеков и
   товаров съедают его первыми, и тогда перестают сохраняться даже
   продажи.

   Здесь снимки лежат отдельно, в IndexedDB — у него лимит на два
   порядка больше (сотни мегабайт). В самой базе остаётся только
   короткая ссылка вида «idb:sales:<id>:receipt», а при загрузке
   приложения снимки возвращаются в память и интерфейс работает
   как раньше: фото на месте, ничего не удалено.
   ============================================================ */
(function () {
  'use strict';

  var DB_NAME = 'poskontrol_photos';
  var STORE = 'photos';
  var dbPromise = null;
  var supported = (function () {
    try { return typeof indexedDB !== 'undefined' && !!indexedDB; } catch (e) { return false; }
  })();

  function open() {
    if (!supported) return Promise.reject(new Error('IndexedDB недоступен'));
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var request;
      try {
        request = indexedDB.open(DB_NAME, 1);
      } catch (e) {
        reject(e);
        return;
      }
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('Не удалось открыть хранилище фото')); };
      request.onblocked = function () { reject(new Error('Хранилище фото занято')); };
    });
    return dbPromise;
  }

  function run(mode, work) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        try {
          tx = db.transaction(STORE, mode);
        } catch (e) {
          reject(e);
          return;
        }
        var store = tx.objectStore(STORE);
        var request = work(store);
        tx.oncomplete = function () { resolve(request && 'result' in request ? request.result : undefined); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  function save(key, value) {
    if (!supported || !key) return Promise.resolve(false);
    return run('readwrite', function (store) { return store.put(value, key); }).then(function () { return true; });
  }

  function get(key) {
    if (!supported || !key) return Promise.resolve(null);
    return run('readonly', function (store) { return store.get(key); }).then(function (value) {
      return typeof value === 'string' ? value : null;
    });
  }

  function remove(key) {
    if (!supported || !key) return Promise.resolve(false);
    return run('readwrite', function (store) { return store.delete(key); }).then(function () { return true; });
  }

  window.PosPhotos = {
    supported: supported,
    save: save,
    get: get,
    remove: remove
  };
})();
