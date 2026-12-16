/* ============================================================
   POS Контроль — «Ночная копия»
   ------------------------------------------------------------
   Раз в сутки, в 03:10 (когда касса точно не работает), устройство
   сохраняет полную копию базы в IndexedDB — рядом с фотографиями,
   где места на два порядка больше, чем в localStorage.

   Зачем: локальная база может пострадать не только от «стёрли
   хранилище браузера». Бывает кривая синхронизация, ошибка импорта,
   испорченный файл. Ночная копия — это точка возврата: её можно
   скачать файлом или восстановить прямо в приложении.

   Копия никогда не трогает живые данные: только читает и складывает.
   Хранятся последние пять ночей.
   ============================================================ */
(function () {
  'use strict';

  var HOUR = 3;
  var MINUTE = 10;
  var KEEP = 5;
  var TICK_EVERY = 10 * 60 * 1000;
  var MAX_BYTES = 50 * 1024 * 1024;   // больше — не тянем в память
  var timer = null;

  function dateKeyOf(ms) {
    if (typeof dayKey === 'function') return dayKey(ms);
    var d = new Date(ms);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function keyOf(dateKey) { return 'night:' + dateKey; }

  function scheduledAt(ms) {
    var d = new Date(ms);
    d.setHours(HOUR, MINUTE, 0, 0);
    return d.getTime();
  }

  function store() {
    var api = window.PosPhotos;
    return api && api.supported ? api : null;
  }

  function metaList() {
    if (typeof DB === 'undefined' || !DB) return [];
    if (!Array.isArray(DB.backups)) DB.backups = [];
    return DB.backups.filter(function (row) {
      return row && typeof row === 'object' && row.id;
    });
  }

  function saveMeta(row) {
    var list = metaList().filter(function (item) { return item.id !== row.id; });
    list.push(row);
    list.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    DB.backups = list;      // подрезка — в prune(): там же чистим и хранилище
  }

  /** Что именно кладём в копию: база без фотографий (они и так в IndexedDB). */
  function payload(now) {
    var ts = now || Date.now();
    var data;
    try {
      data = typeof dbForStorage === 'function' ? dbForStorage() : DB;
    } catch (e) {
      data = DB;
    }
    return {
      app: (typeof APP_CONFIG !== 'undefined' && APP_CONFIG.name) || 'POS Контроль',
      version: (typeof APP_CONFIG !== 'undefined' && APP_CONFIG.version) || '',
      kind: 'night',
      date: dateKeyOf(ts),
      at: ts,
      data: data
    };
  }

  function prune() {
    var api = store();
    var list = metaList().sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    var extra = list.slice(KEEP);
    DB.backups = list.slice(0, KEEP);
    if (typeof saveDB === 'function') {
      try { saveDB(); } catch (e) { /* база сохранится следующим действием */ }
    }
    if (!api) return;
    extra.forEach(function (row) {
      api.remove(keyOf(row.id)).catch(function () { /* не критично */ });
    });
  }

  /**
   * Снимает ночную копию прямо сейчас.
   * Ничего не удаляет и не меняет в данных — только читает базу.
   */
  function saveNow(opts) {
    var options = opts || {};
    var api = store();
    if (!api) {
      return Promise.resolve({ ok: false, reason: 'unsupported' });
    }
    var now = options.at || Date.now();
    var box = payload(now);
    var json;
    try {
      json = JSON.stringify(box);
    } catch (e) {
      return Promise.resolve({ ok: false, reason: 'serialize' });
    }
    if (json.length > MAX_BYTES) {
      return Promise.resolve({ ok: false, reason: 'too-big', bytes: json.length });
    }
    var dateKey = box.date;
    return api.save(keyOf(dateKey), json).then(function (done) {
      if (!done) return { ok: false, reason: 'write' };
      var row = {
        id: dateKey,
        at: now,
        bytes: json.length,
        sales: (box.data.sales || []).length,
        users: (box.data.users || []).length,
        points: (box.data.points || []).length,
        late: !!options.late
      };
      saveMeta(row);
      prune();
      return { ok: true, meta: row };
    }).catch(function (e) {
      return { ok: false, reason: (e && e.message) || 'error' };
    });
  }

  /** Пора снимать копию? Одна копия за календарный день, после 03:10. */
  function isDue(now) {
    var ts = now || Date.now();
    if (ts < scheduledAt(ts)) return false;
    return !metaList().some(function (row) { return row.id === dateKeyOf(ts); });
  }

  function tick(now) {
    var ts = now || Date.now();
    if (!isDue(ts)) return Promise.resolve(null);
    var late = ts - scheduledAt(ts) > 60 * 60 * 1000;
    return saveNow({ at: ts, late: late });
  }

  function list() {
    return metaList().slice().sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  }

  function latest()  {
    var items = list();
    return items.length ? items[0] : null;
  }

  function get(dateKey) {
    var api = store();
    if (!api || !dateKey) return Promise.resolve(null);
    return api.get(keyOf(dateKey)).then(function (raw) {
      if (!raw) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    }).catch(function () { return null; });
  }

  function download(dateKey) {
    return get(dateKey).then(function (box) {
      if (!box) throw new Error('Копия не найдена');
      var text = JSON.stringify(box, null, 2);
      var blob = new Blob([text], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'pos-kontrol-noch-' + (dateKey || dateKeyOf(Date.now())) + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      }, 2000);
      return true;
    });
  }

  /**
   * Возвращает данные из ночной копии. Вызывать только после
   * подтверждения пользователя: текущие данные будут заменены.
   */
  function restore(dateKey) {
    return get(dateKey).then(function (box) {
      if (!box || !box.data) throw new Error('Копия не найдена или повреждена');
      if (typeof importBackup !== 'function') throw new Error('Восстановление недоступно');
      importBackup(box);
      return true;
    });
  }

  function start() {
    if (timer) return;
    tick().catch(function () { /* копия не должна мешать кассе */ });
    timer = setInterval(function () {
      tick().catch(function () { /* ignore */ });
    }, TICK_EVERY);
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  window.PosBackup = {
    TIME: { hour: HOUR, minute: MINUTE },
    KEEP: KEEP,
    supported: function () { return !!store(); },
    scheduledAt: scheduledAt,
    isDue: isDue,
    tick: tick,
    saveNow: saveNow,
    list: list,
    latest: latest,
    get: get,
    download: download,
    restore: restore,
    start: start,
    stop: stop,
    dateKeyOf: dateKeyOf,
    keyOf: keyOf,
    payload: payload
  };
})();
