/* ============================================================
   POS Контроль — страховка на запуске
   ------------------------------------------------------------
   Зачем: любая неожиданная ошибка раньше просто писалась в консоль,
   которую никто не видит. Продавец видел «не показывает», админ —
   «не отправляется», и оба писали в поддержку без деталей.

   Здесь ошибки запоминаются на устройстве (последние 30), помечаются
   версией, экраном и пользователем, и попадают в раздел «Проверка».
   Приложение при этом продолжает работать: ошибка не превращается
   в пустой экран.
   ============================================================ */
(function () {
  'use strict';

  var KEY = 'poskontrol_errors';
  var LIMIT = 30;

  var buffer = null;
  var lastToastAt = 0;

  function load() {
    if (buffer) return buffer;
    buffer = [];
    try {
      var raw = localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) buffer = arr.slice(-LIMIT);
    } catch (e) { buffer = []; }
    return buffer;
  }

  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(buffer.slice(-LIMIT))); } catch (e) { /* ignore */ }
  }

  function pageName() {
    try { return (location.hash || '').replace(/^#\/?/, '').split('?')[0] || 'start'; } catch (e) { return ''; }
  }

  function version() {
    try { return (window.APP_CONFIG && APP_CONFIG.version) || ''; } catch (e) { return ''; }
  }

  function userName() {
    try {
      var u = typeof currentUser === 'function' ? currentUser() : null;
      return u ? (u.fullName || u.username || '') : '';
    } catch (e) { return ''; }
  }

  /** Запоминает ошибку. Одинаковые подряд не дублируются. */
  function record(kind, message, extra) {
    load();
    var text = String(message || '').slice(0, 400);
    var last = buffer[buffer.length - 1];
    if (last && last.kind === kind && last.message === text && Date.now() - last.at < 60000) return last;

    var entry = {
      at: Date.now(),
      kind: kind,
      message: text,
      page: pageName(),
      version: version(),
      user: userName(),
      extra: extra ? String(extra).slice(0, 300) : ''
    };
    buffer.push(entry);
    if (buffer.length > LIMIT) buffer = buffer.slice(-LIMIT);
    persist();
    try { console.error('[POS]', kind, text, extra || ''); } catch (e) { /* ignore */ }
    try { window.dispatchEvent(new CustomEvent('pos:app-error', { detail: entry })); } catch (e) { /* ignore */ }
    return entry;
  }

  function all() { return load().slice(); }

  function since(ts) {
    return all().filter(function (e) { return e.at >= (Number(ts) || 0); });
  }

  function clear() {
    buffer = [];
    persist();
  }

  /** Счётчик для значка в меню: ошибки за последние сутки. */
  function recent(hours) {
    var from = Date.now() - (Number(hours) > 0 ? Number(hours) : 24) * 3600000;
    return since(from);
  }

  window.PosSafety = {
    record: record,
    all: all,
    since: since,
    recent: recent,
    clear: clear,
    storageKey: KEY
  };

  window.addEventListener('error', function (e) {
    if (!e) return;
    // ошибки загрузки картинок/файлов не считаем сбоями приложения
    if (e.target && e.target !== window && e.target.tagName) return;
    record('error', e.message || 'Неизвестная ошибка', (e.filename || '') + ':' + (e.lineno || ''));
  });

  window.addEventListener('unhandledrejection', function (e) {
    var reason = e && e.reason;
    var text = reason && reason.message ? reason.message : String(reason || '');
    record('promise', text || 'Ошибка в фоновой операции');
  });
})();
