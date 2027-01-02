/* ============================================================
   POS Контроль — облако: вход через сервер и синхронизация
   Работает офлайн-first: локальные данные остаются основными,
   изменения уходят на Cloudflare при появлении сети.
   ============================================================ */
(function () {
  'use strict';

  var CONFIG_KEY = 'poskontrol_server';
  /* Прямой адрес Worker на Cloudflare — встроен в сборку.
     Источник — APP_CONFIG.serverUrl, здесь запасное значение на случай отдельной загрузки api.js. */
  var DIRECT_SERVER_URL = (function () {
    var fromConfig = (typeof APP_CONFIG !== 'undefined' && APP_CONFIG && APP_CONFIG.serverUrl) || '';
    var url = fromConfig || 'https://pos-system.my-tt-accaunt235.workers.dev';
    return String(url).trim().replace(/\/+$/, '');
  })();

  /**
   * Если приложение открыто с обычного домена (например, сайт на Vercel),
   * ходим на этот же домен: Vercel проксирует /api/* на Worker. Это избавляет
   * от CORS и от блокировок домена workers.dev в мобильных сетях.
   * На телефоне в APK, из файла и на localhost — только прямой адрес.
   */
  var SITE_BASE = (function () {
    try {
      var loc = window.location;
      if (!loc || !/^https?:$/.test(String(loc.protocol))) return '';
      if (window.Capacitor) return '';
      var host = String(loc.hostname || '');
      if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return '';
      return String(loc.origin || '').replace(/\/+$/, '');
    } catch (e) { return ''; }
  })();

  var DEFAULT_SERVER_URL = SITE_BASE || DIRECT_SERVER_URL;
  var SYNC_COLLECTIONS = ['users', 'points', 'categories', 'products', 'stock', 'supplies', 'sales', 'saleChanges', 'expenses', 'time', 'stockChecks', 'settings'];
  var memoryConfig = null;
  var syncTimer = null;
  var syncInFlight = false;
  var lastFullPull = 0;
  var lastError = null;
  var autoTimer = null;

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
  }

  /* ---------- конфигурация ---------- */

  function serverConfig() {
    var raw = storageGet(CONFIG_KEY);
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return normalizeConfig(parsed);
      } catch (e) { /* ignore */ }
    }
    return normalizeConfig(memoryConfig || {});
  }

  function normalizeConfig(cfg) {
    var url = cfg.url ? String(cfg.url).replace(/\/+$/, '') : '';
    var offlineOnly = cfg.offlineOnly === true;
    // пока сервер не отключён вручную — используем встроенный адрес
    if (!url && !offlineOnly) url = DEFAULT_SERVER_URL;
    return {
      url: url,
      offlineOnly: offlineOnly,
      token: cfg.token || '',
      user: cfg.user || null,
      lastSync: Number(cfg.lastSync) || 0,
      autoSync: cfg.autoSync !== false,
      readOnly: cfg.readOnly === true,
      connectedAt: Number(cfg.connectedAt) || 0,
      // версия данных сервера на момент последней синхронизации —
      // по ней дешёвый пинг понимает, изменилось ли что-то вообще
      lastDeviceReport: Number(cfg.lastDeviceReport) || 0,
      // как часто забирать данные с сервера (0 — только по кнопке)
      pullEvery: (function () {
        var value = Number(cfg.pullEvery);
        if (!isFinite(value)) return DEFAULT_PULL_EVERY;
        return value >= 0 ? value : DEFAULT_PULL_EVERY;
      })(),
      lastPullAt: Number(cfg.lastPullAt) || 0,
      readRows: cfg.readRows && typeof cfg.readRows === 'object'
        ? { day: String(cfg.readRows.day || ''), rows: Number(cfg.readRows.rows) || 0 }
        : null,
      catalogVer: cfg.catalogVer && typeof cfg.catalogVer === 'object' ? cfg.catalogVer : null,
      pullState: cfg.pullState && typeof cfg.pullState === 'object' ? cfg.pullState : {},
      serverVersion: cfg.serverVersion && typeof cfg.serverVersion === 'object'
        ? { v: Number(cfg.serverVersion.v) || 0, d: Number(cfg.serverVersion.d) || 0 }
        : null,
      deviceId: cfg.deviceId || (function () {
        var id = 'dev-' + Math.random().toString(36).slice(2, 10);
        return id;
      })()
    };
  }

  function scopeIdentity(user) {
    if (!user || !user.id) return '';
    var ids = Array.isArray(user.pointIds) ? user.pointIds.filter(Boolean) : [];
    if (!ids.length && user.pointId) ids = [user.pointId];
    return [user.id, user.role || '', ids.slice().sort().join(',')].join('|');
  }

  function saveServerConfig(patch) {
    var previous = serverConfig();
    var next = Object.assign({}, previous, patch || {});
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'url')) {
      var clean = String(patch.url === null || patch.url === undefined ? '' : patch.url).trim().replace(/\/+$/, '');
      if (clean !== next.url) next.pullState = {};
      next.url = clean;
      // пустой адрес = осознанный отказ от сервера, иначе вернётся встроенный
      next.offlineOnly = !clean;
    }
    if (patch && patch.user && scopeIdentity(patch.user) !== scopeIdentity(previous.user)) next.pullState = {};
    if (!next.url && !next.offlineOnly) next.url = DEFAULT_SERVER_URL;
    memoryConfig = next;
    storageSet(CONFIG_KEY, JSON.stringify(next));
    return next;
  }

  function isDefaultServer() {
    var cfg = serverConfig();
    return !!cfg.url && cfg.url === DEFAULT_SERVER_URL;
  }

  function isServerConfigured() {
    var cfg = serverConfig();
    return !!(cfg.url && cfg.token);
  }

  function isOnline() {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  function serverUrl() {
    return serverConfig().url;
  }

  /* ---------- HTTP ---------- */

  async function apiRequest(path, options) {
    options = options || {};
    var cfg = serverConfig();
    var base = options.baseUrl || cfg.url;
    if (!base) throw new Error('Адрес сервера не указан');

    try {
      return await requestOnce(path, options, base);
    } catch (err) {
      // прокси сайта не сработал (или сайт без прокси) — идём к Worker напрямую
      if (err && err.networkError && SITE_BASE && base === SITE_BASE && DIRECT_SERVER_URL && DIRECT_SERVER_URL !== base) {
        return await requestOnce(path, options, DIRECT_SERVER_URL);
      }
      throw err;
    }
  }

  async function requestOnce(path, options, base) {
    var cfg = serverConfig();
    var url = String(base).replace(/\/+$/, '') + path;

    var headers = { 'Content-Type': 'application/json' };
    var token = options.token !== undefined ? options.token : cfg.token;
    if (token && options.auth !== false) headers.Authorization = 'Bearer ' + token;

    var controller = null;
    var timer = null;
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      timer = setTimeout(function () { controller.abort(); }, options.timeout || 20000);
    }

    var response, text;
    try {
      response = await fetch(url, {
        method: options.method || 'GET',
        headers: headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller ? controller.signal : undefined,
        cache: 'no-store'
      });
      // Заголовки уже пришли, но на слабой связи тело тоже может зависнуть.
      text = await response.text();
    } catch (err) {
      if (timer) clearTimeout(timer);
      var message = err && err.name === 'AbortError'
        ? 'Сервер не ответил вовремя. Проверьте интернет и адрес сервера'
        : 'Нет связи с сервером. Проверьте интернет и адрес';
      var networkError = new Error(message);
      networkError.networkError = true;
      networkError.host = (function () { try { return String(url).split('/')[2] || ''; } catch (e) { return ''; } })();
      throw networkError;
    }
    if (timer) clearTimeout(timer);

    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }

    if (!response.ok) {
      var msg = (data && (data.error || data.message)) || ('Ошибка сервера (' + response.status + ')');
      // у сервера есть ещё details — без него ошибку не разобрать
      if (data && data.details && String(data.details).indexOf(msg) === -1) {
        msg += ': ' + String(data.details).slice(0, 180);
      }
      var error = new Error(msg);
      error.status = response.status;
      error.code = data && data.code;
      error.data = data;
      throw error;
    }
    return data;
  }

  /**
   * Диагностика связи: проверяет и прокси сайта, и прямой адрес Worker.
   * Нужна, когда «нет связи» — сразу видно, что именно не отвечает.
   */
  async function diagnose() {
    var out = { site: null, direct: null };
    if (SITE_BASE) {
      try {
        var viaSite = await requestOnce('/api/health', { auth: false, timeout: 12000 }, SITE_BASE);
        out.site = { ok: !!(viaSite && viaSite.ok), users: viaSite && viaSite.users, version: viaSite && viaSite.version };
      } catch (e) {
        out.site = { ok: false, error: e.message + (e.status ? ' (' + e.status + ')' : '') };
      }
    }
    try {
      var direct = await requestOnce('/api/health', { auth: false, timeout: 12000 }, DIRECT_SERVER_URL);
      out.direct = { ok: !!(direct && direct.ok), users: direct && direct.users, version: direct && direct.version };
    } catch (e) {
      out.direct = { ok: false, error: e.message + (e.status ? ' (' + e.status + ')' : '') };
    }
    out.siteBase = SITE_BASE;
    out.directUrl = DIRECT_SERVER_URL;
    return out;
  }

  async function testServer(url) {
    var clean = String(url || serverConfig().url || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(clean)) throw new Error('Адрес должен начинаться с https:// (или http:// для локальной сети)');
    var data = await apiRequest('/api/health', { baseUrl: clean, auth: false, timeout: 15000 });
    if (!data || !data.ok) throw new Error('По адресу отвечает не POS-сервер');
    return data;
  }

  /* ---------- метки синхронизации ---------- */

  function ensureSyncState() {
    if (!DB._sync) DB._sync = {};
    if (!DB._sync.versions) DB._sync.versions = {};
    if (!DB._sync.deleted) DB._sync.deleted = {};
    return DB._sync;
  }

  function collectionData(collection) {
    if (collection === 'settings') {
      return [Object.assign({ id: 'app' }, DB.settings)];
    }
    return Array.isArray(DB[collection]) ? DB[collection] : [];
  }

  function markVersions(collection, records) {
    var state = ensureSyncState();
    if (!state.versions[collection]) state.versions[collection] = {};
    records.forEach(function (record) {
      if (record && record.id) state.versions[collection][record.id] = record.updatedAt || record.createdAt || 0;
    });
  }

  function markDeleted(collection, id) {
    if (!id) return;
    var state = ensureSyncState();
    if (!state.deleted[collection]) state.deleted[collection] = [];
    var exists = state.deleted[collection].some(function (x) { return x.id === id; });
    if (!exists) state.deleted[collection].push({ id: id, at: Date.now() });
    saveDB();
  }

  /** Сегодняшняя дата строкой — для дневного бюджета чтений. */
  function dayStamp(date) {
    var d = date || new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  /** Сколько строк мы получили с сервера за сегодня (по нашей же статистике). */
  function readRowsToday() {
    var cfg = serverConfig();
    var today = dayStamp();
    if (!cfg.readRows || cfg.readRows.day !== today) return 0;
    return Number(cfg.readRows.rows) || 0;
  }

  function addReadRows(count) {
    if (!count || count < 0) return;
    var today = dayStamp();
    var current = readRowsToday();
    saveServerConfig({ readRows: { day: today, rows: current + Math.round(count) } });
  }

  /** Предохранитель: чем больше прочитали, тем реже ходим сами. */
  function budgetState() {
    var rows = readRowsToday();
    if (rows >= READ_HARD_LIMIT) return { level: 'hard', rows: rows, factor: 0 };
    if (rows >= READ_SOFT_LIMIT) return { level: 'soft', rows: rows, factor: 2 };
    return { level: 'ok', rows: rows, factor: 1 };
  }

  /** Индикаторы «есть новое на сервере» по группам данных. */
  var serverHasNew = { catalog: false, data: false };

  /** Запомнить, что сервер сообщил о новых данных (для значка «есть новое»). */
  function noteServerVersions(ping) {
    if (!ping) return;
    var cfg = serverConfig();
    var known = cfg.serverVersion || null;
    if (!known || Number(ping.v) !== Number(known.v) || Number(ping.d) !== Number(known.d)) {
      serverHasNew.data = true;
    }
    if (catalogChanged(cfg.catalogVer, ping.collections)) serverHasNew.catalog = true;
  }

  /** Изменились ли справочники: товары, цены, точки, пользователи, настройки. */
  function catalogChanged(prev, next) {
    if (!next || typeof next !== 'object') return false;
    if (!prev || typeof prev !== 'object') return false;
    for (var i = 0; i < CATALOG_COLLECTIONS.length; i++) {
      var name = CATALOG_COLLECTIONS[i];
      var before = prev[name] || { v: 0, d: 0 };
      var now = next[name] || { v: 0, d: 0 };
      if (Number(before.v) !== Number(now.v) || Number(before.d) !== Number(now.d)) return true;
    }
    return false;
  }

  function collectionsOf(groups) {
    var out = {};
    (groups || []).forEach(function (group) {
      out[group] = true;
    });
    return out;
  }

  /* ---------- Справочники: правки уходят сразу и приходят за секунды ---------- */

  var pushSoonTimer = null;
  var lastCatalogSignature = null;
  var catalogWatchTimer = null;
  var lastCatalogVersion = null;

  /** Отпечаток справочников на устройстве: любой признак правки. */
  function catalogSignature() {
    if (!DB) return '';              // база ещё не загружена
    var parts = [];
    ['users', 'points', 'products', 'categories'].forEach(function (name) {
      var list = DB[name] || [];
      var stamp = 0;
      list.forEach(function (row) {
        if (!row) return;
        var t = row.updatedAt || row.createdAt || 0;
        if (t > stamp) stamp = t;
      });
      parts.push(name.charAt(0) + ':' + list.length + ':' + stamp);
    });
    // поставка меняет документы и остатки — оба счётчика в отпечатке
    var supplies = DB.supplies || [];
    var supStamp = 0;
    supplies.forEach(function (row) { if (row) { var t = row.updatedAt || row.createdAt || 0; if (t > supStamp) supStamp = t; } });
    parts.push('sp:' + supplies.length + ':' + supStamp);
    // Склад намеренно не входит в отпечаток: он меняется от каждой продажи, и
    // любое такое изменение гнало бы перечитывание данных на всех устройствах.
    parts.push('s:' + ((DB.settings && DB.settings.updatedAt) || 0));
    return parts.join('|');
  }

  /** Новая привязка товара к точке, сотрудник, пароль, точка — отправляем сразу. */
  function noteCatalogTouched() {
    if (!DB) return;
    var signature = catalogSignature();
    if (lastCatalogSignature === null) { lastCatalogSignature = signature; return; }
    if (signature === lastCatalogSignature) return;
    lastCatalogSignature = signature;
    if (!isServerConfigured() || !isOnline()) return;
    // пришли чужие правки — отправлять нечего
    if (pendingCount() === 0) return;
    clearTimeout(pushSoonTimer);
    // короткая пауза: несколько правок подряд уезжают одним пакетом
    pushSoonTimer = setTimeout(function () {
      syncNow({ silent: true, push: true, force: true });
    }, 900);
  }

  /** Проверка версии справочников на сервере: одно чтение KV, без строк D1. */
  async function catalogVersionNow() {
    try {
      var res = await apiRequest('/api/catalog-version', { timeout: 12000 });
      return res && res.ok ? String(res.v || '') : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Сторож справочников: пока приложение открыто, раз в 20 секунд смотрим
   * версию в KV. Дёшево (строки D1 не тратятся), а новый сотрудник, смена
   * пароля или привязка товара появляются на других устройствах за секунды.
   */
  function startCatalogWatch(interval) {
    if (catalogWatchTimer) clearInterval(catalogWatchTimer);
    if (!isServerConfigured()) return;
    lastCatalogVersion = null;
    // раз в минуту: чаще — лишние запросы к серверу и риск упереться в лимит D1
    var every = Number(interval) > 0 ? Number(interval) : 60000;
    catalogWatchTimer = setInterval(async function () {
      if (document.visibilityState !== 'visible' || !isServerConfigured() || !isOnline()) return;
      var version = await catalogVersionNow();
      if (version && version !== lastCatalogVersion) {
        serverHasNew.catalog = true;
        // Не отмечаем версию полученной до конца прохода и не теряем
        // обновление при ошибке. Новый протокол продолжит с сохранённой страницы.
        var result = await syncNow({ silent: true, only: CATALOG_COLLECTIONS, pull: true });
        if (result && !result.error && !result.skipped && !result.hasMore) lastCatalogVersion = version;
        return;
      }
      // Поставка двигает KV-версию, но каждую продажу туда не пишем.
      // Пока открыты склад/касса, сверяем компактные счётчики D1 раз в минуту.
      // При отсутствии изменений журнал не перечитывается.
      var hash = String(location.hash || '');
      if (!/^#\/(stock|cash)(?:$|[?\/])/.test(hash) && !document.querySelector('#stockRefresh')) return;
      try {
        var ping = await apiRequest('/api/ping?fresh=1', { timeout: 12000 });
        var cfg = serverConfig();
        var observed = ping && ping.collections;
        if (!observed) return;
        var stockVersion = observed.stock || { v:0, d:0 };
        var seen = (cfg.catalogVer && cfg.catalogVer.stock) || null;
        if (!seen || Number(stockVersion.v) !== Number(seen.v) || Number(stockVersion.d) !== Number(seen.d)) {
          await syncNow({ silent: true, only: ['stock', 'supplies'], pull: true });
        }
      } catch (e) { /* касса офлайн продолжает работать; следующая проверка повторится */ }
    }, Math.max(200, every));
  }

  /** Версия приложения — её видит администратор в списке устройств. */
  function appVersion() {
    try { return (typeof APP_CONFIG !== 'undefined' && APP_CONFIG.version) || ''; } catch (e) { return ''; }
  }

  /** Понятное название платформы вместо длинной строки user-agent. */
  function platformName() {
    var ua = '';
    try { ua = String((navigator && navigator.userAgent) || ''); } catch (e) { return ''; }
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Mac OS X|Macintosh/i.test(ua)) return 'Mac';
    if (/Linux/i.test(ua)) return 'Linux';
    return 'Сайт';
  }

  /**
   * Медленная сеть. На 2G фотографии весят больше всего остального, поэтому
   * снимок отправляем позже — когда появится нормальная связь. Сама продажа
   * уходит на сервер сразу, фото остаётся на устройстве и никуда не пропадает.
   */
  function slowNetwork() {
    try {
      var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
      if (!conn) return false;
      if (conn.saveData) return true;
      var type = String(conn.effectiveType || '');
      if (type.indexOf('2g') === -1) return false;
      return conn.type !== 'wifi';
    } catch (e) { return false; }
  }

  /** Фото, из-за которого запись становится тяжёлой. */
  function hasHeavyPhoto(record) {
    if (!record || typeof record !== 'object') return false;
    var fields = ['photo', 'receipt'];
    for (var i = 0; i < fields.length; i++) {
      var value = record[fields[i]];
      if (typeof value === 'string' && value.indexOf('data:') === 0 && value.length > 40000) return true;
    }
    return false;
  }

  /* ---------- Фото в хранилище (Workers KV, бесплатно) ---------- */

  var PHOTO_SYNC_FIELDS = ['photo', 'receipt'];
  var photosOff = false;                 // сервер без хранилища — шлём снимки внутри записи
  var photoUploaded = {};                // collection:id:field → {value, url}
  var photoLinkFails = {};               // неудачные скачивания, чтобы не долбить сервер

  function bytesToBase64(bytes) {
    var out = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(out);
  }

  function isPhotoLink(value) {
    return typeof value === 'string' && value.indexOf('/api/photos/') !== -1;
  }

  function isInlinePhoto(value) {
    return typeof value === 'string' && value.indexOf('data:') === 0 && value.length > 40000;
  }

  function photoCacheKey(collection, id, field) {
    return collection + ':' + id + ':' + field;
  }

  /** Кладёт снимок в хранилище и возвращает короткую ссылку. */
  async function uploadPhoto(value) {
    if (photosOff) return null;
    try {
      var res = await apiRequest('/api/photos', { method: 'POST', body: { data: value }, timeout: 60000 });
      if (res && res.url) return res.url;
      return null;
    } catch (err) {
      // 501 — сервер без хранилища: дальше в этой сессии не пробуем,
      // снимок уйдёт внутри записи, как раньше
      if (err && (err.status === 501 || err.code === 'photos-off' || err.status === 404)) photosOff = true;
      return null;
    }
  }

  /**
   * Заменяет тяжёлые снимки короткими ссылками перед отправкой: остальные
   * устройства не будут качать мегабайты, а увидят ссылку и скачают снимок
   * только при показе. Сами снимки на устройстве остаются нетронутыми.
   */
  async function preparePhotosForSend(changes, maxUploads) {
    if (photosOff) return 0;
    var pending = [];
    Object.keys(changes).forEach(function (collection) {
      changes[collection].forEach(function (record, index) {
        if (!record || !record.id) return;
        PHOTO_SYNC_FIELDS.forEach(function (field) {
          var value = record[field];
          if (!isInlinePhoto(value)) return;
          var cached = photoUploaded[photoCacheKey(collection, record.id, field)];
          if (cached && cached.value === value && cached.url) {
            pending.push({ collection: collection, index: index, field: field, url: cached.url });
            return;
          }
          pending.push({ collection: collection, index: index, field: field, value: value });
        });
      });
    });
    if (!pending.length) return 0;

    var copies = {};
    function copyOf(collection, index) {
      if (!copies[collection]) copies[collection] = {};
      if (!copies[collection][index]) {
        copies[collection][index] = Object.assign({}, changes[collection][index]);
        changes[collection][index] = copies[collection][index];
      }
      return copies[collection][index];
    }

    var uploaded = 0;
    var limit = typeof maxUploads === 'number' ? maxUploads : 4;
    var sent = 0;
    for (var i = 0; i < pending.length; i++) {
      var item = pending[i];
      var url = item.url || null;
      if (!url) {
        if (sent >= limit) continue;      // остальное — следующим проходом
        sent++;
        url = await uploadPhoto(item.value);
      }
      if (!url) continue;
      var target = copyOf(item.collection, item.index);
      target[item.field] = url;
      // Равный размер не означает одинаковый снимок. Ограничиваем число
      // ссылок на исходные строки, чтобы не удерживать всю историю фото.
      if (item.value) {
        var key = photoCacheKey(item.collection, target.id, item.field);
        var keys = Object.keys(photoUploaded);
        if (!photoUploaded[key] && keys.length >= 8) delete photoUploaded[keys[0]];
        photoUploaded[key] = { value: item.value, url: url };
      }
      uploaded++;
    }
    return uploaded;
  }

  /**
   * Скачивает снимки, пришедшие ссылками, и кладёт их к себе: дальше снимок
   * доступен без интернета, как будто он всегда был на этом устройстве.
   */
  function pullPhotoLinks(maxDownload) {
    var limit = typeof maxDownload === 'number' ? maxDownload : 3;
    var jobs = [];
    ['products', 'sales', 'users'].forEach(function (collection) {
      (DB[collection] || []).forEach(function (row) {
        if (!row || !row.id) return;
        PHOTO_SYNC_FIELDS.forEach(function (field) {
          var value = row[field];
          if (!isPhotoLink(value)) return;
          if (photoLinkFails[value]) return;
          jobs.push({ collection: collection, row: row, field: field, url: value });
        });
      });
    });
    if (!jobs.length) return Promise.resolve(0);

    function download(job) {
      return fetch(job.url, { cache: 'force-cache' }).then(function (res) {
        if (!res || !res.ok) throw new Error('photo ' + (res && res.status));
        return res.arrayBuffer().then(function (buffer) { return { buffer: buffer, res: res }; });
      }).then(function (got) {
        var buffer = got.buffer;
        var res = got.res;
        var bytes = new Uint8Array(buffer);
        if (!bytes.length) throw new Error('empty');
        var type = 'image/jpeg';
        try {
          if (res && res.headers && res.headers.get) type = res.headers.get('content-type') || type;
        } catch (e) { /* оставляем jpeg */ }
        job.row[job.field] = 'data:' + type + ';base64,' + bytesToBase64(bytes);
        saveDB();
        return 1;
      }).catch(function () {
        photoLinkFails[job.url] = Date.now();
        return 0;
      });
    }

    var queue = jobs.slice(0, limit);
    var done = 0;
    return queue.reduce(function (chain, job) {
      return chain.then(function () { return download(job); }).then(function (n) { done += n; });
    }, Promise.resolve()).then(function () { return done; });
  }

  /** Очередь записей, у которых фото ещё не доехало до сервера. */
  function photoQueue() {
    var state = ensureSyncState();
    if (!state.photoQueue) state.photoQueue = {};
    return state.photoQueue;
  }

  function rememberPhotoPending(list) {
    if (!list || !list.length) return;
    var queue = photoQueue();
    list.forEach(function (item) {
      if (!queue[item.collection]) queue[item.collection] = {};
      queue[item.collection][item.id] = Date.now();
    });
    saveDB();
  }

  function forgetPhotoPending(collection, id) {
    var queue = photoQueue();
    if (queue[collection] && queue[collection][id]) {
      delete queue[collection][id];
      saveDB();
    }
  }

  /** Ссылка на фото, ещё не поднятую из IndexedDB, — такую запись не отправляем. */
  function hasPhotoMarker(record) {
    if (!record || typeof record !== 'object') return false;
    var fields = ['photo', 'receipt'];
    for (var i = 0; i < fields.length; i++) {
      var value = record[fields[i]];
      if (typeof value === 'string' && value.indexOf('idb:') === 0) return true;
    }
    return false;
  }

  function collectChanges() {
    var state = ensureSyncState();
    var changes = {};
    SYNC_COLLECTIONS.forEach(function (collection) {
      var known = state.versions[collection] || {};
      var dirty = collectionData(collection).filter(function (record) {
        if (!record || !record.id) return false;
        if (hasPhotoMarker(record)) return false;
        var stamp = record.updatedAt || record.createdAt || 0;
        return stamp > (known[record.id] || 0);
      });
      // записи, у которых фото не доехало (2G), отправляем снова, пока снимок не уйдёт
      var queued = (state.photoQueue && state.photoQueue[collection]) || {};
      collectionData(collection).forEach(function (record) {
        if (!record || !record.id || hasPhotoMarker(record)) return;
        if (!queued[record.id]) return;
        if (dirty.indexOf(record) !== -1) return;
        dirty.push(record);
      });
      if (dirty.length) changes[collection] = dirty;
    });
    return changes;
  }

  function collectDeletions() {
    var state = ensureSyncState();
    var deletions = {};
    Object.keys(state.deleted).forEach(function (collection) {
      var list = (state.deleted[collection] || []).slice(0, 500).map(function (x) { return x.id; });
      if (list.length) deletions[collection] = list;
    });
    return deletions;
  }

  function pendingDetails() {
    var changes = collectChanges();
    var deletions = collectDeletions();
    var out = {};
    Object.keys(changes).forEach(function (c) { out[c] = changes[c].length; });
    Object.keys(deletions).forEach(function (c) { out['удаления:' + c] = deletions[c].length; });
    return out;
  }

  function pendingCount() {
    var changes = collectChanges();
    var deletions = collectDeletions();
    var count = 0;
    // настройки синхронизируются всегда и не помечаются принятыми:
    // в счётчике «в очереди» они висели бы вечно
    Object.keys(changes).forEach(function (c) { if (c === 'settings') return; count += changes[c].length; });
    Object.keys(deletions).forEach(function (c) { count += deletions[c].length; });
    return count;
  }

  /**
   * Ограничение размера запроса: бесплатный тариф Workers даёт 10 мс CPU,
   * поэтому большой пакет (например, продажи с фото чеков) отправляем частями.
   * Самые тяжёлые записи откладываются на следующий проход.
   */
  function trimChanges(changes, deletions, limit) {
    var cut = false;
    [changes, deletions].forEach(function (groups) {
      Object.keys(groups).forEach(function (name) {
        if (groups[name].length > 300) {
          groups[name] = groups[name].slice(0, 300);
          cut = true;
        }
      });
    });
    var payload = JSON.stringify({ changes: changes, deletions: deletions });
    if (payload.length <= limit) return cut;
    var size = payload.length;

    // Раньше на каждый отложенный чек отправка сериализовалась заново целиком,
    // да ещё и каждая запись отдельно: полторы сотни чеков с фото держали окно
    // замершим больше десяти секунд при каждом сохранении. Теперь вес каждой
    // записи считается один раз, а тяжёлые записи откладываются пачкой.
    var heavy = [];
    Object.keys(changes).forEach(function (col) {
      (changes[col] || []).forEach(function (item) {
        var len = JSON.stringify(item).length;
        if (len >= 4000) heavy.push({ col: col, item: item, len: len });
      });
    });
    if (!heavy.length) return cut;
    heavy.sort(function (a, b) { return b.len - a.len; });

    var left = {};
    Object.keys(changes).forEach(function (col) { left[col] = (changes[col] || []).length; });

    var drop = [];
    for (var i = 0; i < heavy.length && size > limit; i++) {
      var cand = heavy[i];
      // последнюю запись коллекции оставляем, иначе она исчезнет из отправки
      if (left[cand.col] <= 1) continue;
      left[cand.col]--;
      size -= cand.len + 1;            // +1 — запятая между записями
      drop.push(cand);
    }
    if (!drop.length) return cut;

    drop.forEach(function (cand) {
      var list = changes[cand.col];
      if (!list) return;
      var idx = list.indexOf(cand.item);
      if (idx !== -1) list.splice(idx, 1);
    });
    Object.keys(changes).forEach(function (col) {
      if (!changes[col] || !changes[col].length) delete changes[col];
    });
    return true;
  }

  /* ---------- слияние данных с сервером ---------- */

  function mergeCollections(changes, deletions) {
    var state = ensureSyncState();
    var applied = 0;

    Object.keys(changes || {}).forEach(function (collection) {
      if (SYNC_COLLECTIONS.indexOf(collection) === -1) return;

      if (collection === 'settings') {
        var incomingSettings = (changes[collection] || [])[0];
        if (!incomingSettings) return;
        var localStamp = DB.settings.updatedAt || 0;
        if ((incomingSettings.updatedAt || 0) >= localStamp) {
          var copy = Object.assign({}, incomingSettings);
          delete copy.id;
          DB.settings = Object.assign({}, DB.settings, copy);
          applied++;
        }
        if (!state.versions.settings) state.versions.settings = {};
        state.versions.settings.app = incomingSettings.updatedAt || 0;
        return;
      }

      if (!Array.isArray(DB[collection])) DB[collection] = [];
      var localById = {};
      DB[collection].forEach(function (row, index) {
        if (row && row.id) localById[row.id] = { row: row, index: index };
      });

      (changes[collection] || []).forEach(function (incoming) {
        if (!incoming || !incoming.id) return;
        var stamp = incoming.updatedAt || incoming.createdAt || 0;
        var existing = localById[incoming.id];

        if (!existing) {
          var fresh = Object.assign({}, incoming);
          if (collection === 'users' && !fresh.pass) fresh.pass = null;
          // тот же сотрудник может уже быть на устройстве под локальным id (импорт CSV):
          // связываем записи, а не плодим дубль с тем же логином
          if (collection === 'users' && typeof linkLocalUser === 'function') {
            var collide = DB.users.find(function (u) {
              return u && String(u.username || '').toLowerCase() === String(fresh.username || '').toLowerCase();
            });
            if (collide) {
              linkLocalUser(collide.id, fresh);
              applied++;
              if (!state.versions[collection]) state.versions[collection] = {};
              state.versions[collection][incoming.id] = Math.max(state.versions[collection][incoming.id] || 0, stamp);
              return;
            }
          }
          DB[collection].push(fresh);
          applied++;
        } else if (collection === 'stock' && typeof mergeStockRows === 'function') {
          // склад: объединяем журнал движений, остаток пересчитываем из него
          var mergedStock = mergeStockRows(existing.row, incoming);
          // Получение чужого движения не означает подтверждения локального.
          // Если серверный журнал неполный, оставить объединённую запись в очереди.
          var remoteKeys = Object.create(null);
          (incoming.history || []).forEach(function (h) { remoteKeys[stockMoveKey(h)] = true; });
          var differs = mergedStock.history.some(function (h) { return !remoteKeys[stockMoveKey(h)]; }) ||
            (Number(mergedStock.baseQty) || 0) !== (Number(incoming.baseQty) || 0) ||
            (Number(mergedStock.baseAt) || 0) !== (Number(incoming.baseAt) || 0);
          if (differs) {
            var knownStock = (state.versions.stock || {})[incoming.id] || 0;
            mergedStock.updatedAt = Math.max(Number(mergedStock.updatedAt) || 0, Number(stamp) || 0, knownStock) + 1;
          }
          DB[collection][existing.index] = mergedStock;
          applied++;
        } else {
          var localStamp = existing.row.updatedAt || existing.row.createdAt || 0;
          if (collection === 'users') {
            // Назначенные точки не должны пропадать: старый экземпляр записи без
            // точек не затирает назначения, а объединяется с ними.
            var localPointIds = Array.isArray(existing.row.pointIds) ? existing.row.pointIds.filter(Boolean) : [];
            var incomingPointIds = Array.isArray(incoming.pointIds) ? incoming.pointIds.filter(Boolean) : [];
            var unionIds = localPointIds.slice();
            incomingPointIds.forEach(function (id) { if (unionIds.indexOf(id) === -1) unionIds.push(id); });
            if (stamp > localStamp) {
              var mergedUser = Object.assign({}, existing.row, incoming);
              if (existing.row.pass) mergedUser.pass = existing.row.pass;
              if (!incomingPointIds.length) mergedUser.pointIds = localPointIds;
              else mergedUser.pointIds = unionIds;
              DB[collection][existing.index] = mergedUser;
              applied++;
            } else if (unionIds.length !== localPointIds.length) {
              existing.row.pointIds = unionIds;
              applied++;
            }
            if (!state.versions[collection]) state.versions[collection] = {};
            state.versions[collection][incoming.id] = Math.max(state.versions[collection][incoming.id] || 0, stamp);
            return;
          }
          if (stamp > localStamp) {
            var merged = Object.assign({}, existing.row, incoming);
            DB[collection][existing.index] = merged;
            applied++;
          }
        }
        if (!state.versions[collection]) state.versions[collection] = {};
        state.versions[collection][incoming.id] = Math.max(state.versions[collection][incoming.id] || 0, stamp);
      });
    });

    Object.keys(deletions || {}).forEach(function (collection) {
      if (SYNC_COLLECTIONS.indexOf(collection) === -1) return;
      var ids = deletions[collection] || [];
      if (!ids.length) return;

      if (collection === 'settings') return;

      DB[collection] = (DB[collection] || []).filter(function (row) {
        return ids.indexOf(row.id) === -1;
      });
      applied += ids.length;
      if (DB.session && collection === 'users' && ids.indexOf(DB.session.userId) !== -1) {
        DB.session = null;
      }
    });

    if (applied) saveDB();
    return applied;
  }

  /**
   * Своя запись сотрудника из ответа синхронизации.
   *
   * Назначенные точки приезжали на устройство только при входе: продавец, который
   * не выходил из приложения, мог неделями не видеть новую точку, а после
   * строгого фильтра в 3.6.47 — не видеть ни одной. Сервер теперь присылает
   * запись сотрудника в каждом ответе (`user`), здесь её и применяем.
   */
  function applySelfUser(serverUser) {
    if (!serverUser || !serverUser.id) return false;
    if (serverUser.pointIds === undefined && serverUser.pointId === undefined) return false;
    var local = (DB.users || []).filter(function (u) { return u && u.id === serverUser.id; })[0];
    if (!local) return false;

    var serverIds = Array.isArray(serverUser.pointIds) ? serverUser.pointIds.filter(Boolean) : [];
    if (!serverIds.length && serverUser.pointId) serverIds = [serverUser.pointId];
    var localIds = Array.isArray(local.pointIds) ? local.pointIds.filter(Boolean) : [];
    if (!localIds.length && local.pointId) localIds = [local.pointId];

    var same = serverIds.length === localIds.length && serverIds.every(function (id) {
      return localIds.indexOf(id) !== -1;
    });

    var changed = false;
    if (!same) {
      // сервер — источник правды по назначениям: убираем и добавляем ровно то, что он сказал
      local.pointIds = serverIds.slice();
      local.pointId = local.pointIds[0] || null;
      changed = true;
      var session = DB.session;
      if (session && session.pointId && local.pointIds.indexOf(session.pointId) === -1) {
        session.pointId = null;   // активной точки больше нет — приложение выберет первую доступную
      }
    }
    if (serverUser.updatedAt && serverUser.updatedAt > (local.updatedAt || 0)) {
      local.updatedAt = serverUser.updatedAt;
    }
    return changed;
  }

  function pruneDeletions(sent) {
    var state = ensureSyncState();
    Object.keys(sent || {}).forEach(function (collection) {
      var ids = sent[collection] || [];
      if (!state.deleted[collection]) return;
      state.deleted[collection] = state.deleted[collection].filter(function (item) {
        return ids.indexOf(item.id) === -1;
      });
      if (!state.deleted[collection].length) delete state.deleted[collection];
    });
  }

  /* ---------- синхронизация ---------- */

  var DEFAULT_PULL_EVERY = 2 * 60 * 60 * 1000;   // 2 часа
  // Сервер отдаёт данные порциями по 200 строк. Догон идёт в несколько
  // страниц подряд, но с ограничением: одно нажатие или один автопроход
  // не должны читать базу бесконечно. 10 страниц = 2000 строк за проход.
  var MAX_PULL_PAGES = 10;
  var CATALOG_EVERY = 10 * 60 * 1000;            // справочники проверяем часто, но дёшево
  var PUSH_EVERY = 5 * 60 * 1000;                // своё отправляем часто: это записи, не чтения
  // Тариф Workers Paid: месячные лимиты D1 вместо суточных Free. Пороги нужны
  // только как аварийный тормоз (например, если кто-то читает базу в цикле).
  // Нормальный расход устройства — 1–2 тыс. строк в сутки, поэтому вечером
  // и ночью автоматические обновления больше не встают.
  var READ_SOFT_LIMIT = 500000;                  // далее интервалы удваиваются
  var READ_HARD_LIMIT = 2000000;                 // далее автоматические обновления встают
  // поставки и склад — тоже мгновенно: приход должен быть виден продавцу сразу
  var CATALOG_COLLECTIONS = ['products', 'points', 'categories', 'users', 'settings', 'supplies', 'stock'];
  var quotaUntil = 0;      // до этого времени сервер просил не беспокоить
  var lastUserAction = 0;  // когда пользователь последний раз что-то нажимал
  var nightTimer = null;   // таймер ночной сверки

  function validSyncLists(groups) {
    return groups && typeof groups === 'object' && !Array.isArray(groups) &&
      Object.keys(groups).every(function (name) { return Array.isArray(groups[name]); });
  }

  async function syncNow(options) {
    options = options || {};
    // пауза из-за дневного лимита сервера — но ручная кнопка всегда пробивает
    if (Date.now() < quotaUntil && !options.force && options.silent !== false) {
      return { skipped: true, quota: true };
    }
    if (!isServerConfigured()) {
      if (!options.silent) toast('Сначала подключите сервер в настройках', 'warn');
      return { skipped: true };
    }
    if (!isOnline()) {
      lastError = 'Нет интернета';
      if (!options.silent) toast('Нет интернета — данные сохранятся и отправятся позже', 'warn');
      return { skipped: true, offline: true };
    }
    if (syncInFlight) {
      // уже идёт синхронизация — дожидаемся её и повторяем запрос
      if (options.queued) return { skipped: true, busy: true };
      return new Promise(function (resolve) {
        var tries = 0;
        var wait = setInterval(function () {
          tries++;
          if (!syncInFlight) {
            clearInterval(wait);
            syncNow(Object.assign({}, options, { queued: true, silent: options.silent })).then(resolve);
          } else if (tries > 50) {
            clearInterval(wait);
            resolve({ skipped: true, busy: true });
          }
        }, 100);
      });
    }

    syncInFlight = true;
    try {
      ensureSyncState();
      var cfg = serverConfig();
      // режим «только чтение»: с сервера берём, на сервер не отправляем ничего
      var changes = cfg.readOnly ? {} : collectChanges();
      var deletions = cfg.readOnly ? {} : collectDeletions();
      var trimmed = cfg.readOnly ? false : trimChanges(changes, deletions, 500000);

      // За время загрузки фото или ожидания ответа кассир может изменить
      // чек. Подтверждать можно только ту версию, которая ушла на сервер.
      changes = JSON.parse(JSON.stringify(changes));

      // На 2G снимок весит больше всей остальной записи. Отправляем продажу
      // сразу, а фото — следующим проходом, когда связь станет нормальной.
      var deferredPhotos = [];
      if (slowNetwork() && !cfg.readOnly) {
        Object.keys(changes).forEach(function (name) {
          changes[name] = changes[name].map(function (record) {
            if (!hasHeavyPhoto(record)) return record;
            var copy = Object.assign({}, record);
            ['photo', 'receipt'].forEach(function (field) {
              if (typeof copy[field] === 'string' && copy[field].indexOf('data:') === 0) delete copy[field];
            });
            copy.photoPending = true;
            deferredPhotos.push({ collection: name, id: record.id });
            return copy;
          });
        });
      }

      // На нормальной сети снимки уходят в хранилище, а в записи остаётся
      // короткая ссылка: остальные устройства не качают мегабайты.
      if (!cfg.readOnly && !slowNetwork()) {
        await preparePhotosForSend(changes, 4);
      }

      // настройки синхронизируются всегда и не помечаются принятыми —
      // для решения «идти в сеть или нет» их не считаем
      var hasLocalChanges = Object.keys(changes).filter(function (name) { return name !== 'settings'; }).length > 0 ||
        Object.keys(deletions).length > 0;
      var knownVersion = cfg.serverVersion || null;

      // ---- режим работы: отправка (записи) или получение (чтения) ----
      // Записи почти не тратят лимит, чтения — основной расход. Поэтому своё
      // отправляем часто, а чужое забираем по расписанию.
      var manual = options.manual === true;
      var manualPull = manual || options.full === true;
      var budget = budgetState();
      var factor = budget.level === 'hard' ? 1 : budget.factor;
      var pullEvery = cfg.pullEvery;
      var duePull = pullEvery > 0 && Date.now() - (cfg.lastPullAt || 0) >= pullEvery * factor;
      var wantPull = manualPull || duePull || options.pull === true || !!options.only;
      if (!manualPull && options.force !== true && budget.level === 'hard') wantPull = false;
      // отправка своей правки — это записи: забирать данные незачем
      if (options.push === true) wantPull = false;
      var pushOnly = !wantPull;

      // Отправка без чтений: сервер принимает данные и ничего не отдаёт.
      if (pushOnly && !hasLocalChanges && !trimmed) {
        var pingVersions = null;
        try {
          var reportDevice = Date.now() - (cfg.lastDeviceReport || 0) > 30 * 60 * 1000;
          var pingUrl = '/api/ping';
          // ручное обновление — всегда свежие данные, мимо кэша на 15 секунд
          if (manualPull) pingUrl += '?fresh=1';
          if (reportDevice) {
            pingUrl += (pingUrl.indexOf('?') === -1 ? '?' : '&') + 'd=' + encodeURIComponent(cfg.deviceId || '') +
              '&v=' + encodeURIComponent(appVersion()) +
              '&p=' + encodeURIComponent(platformName());
          }
          var ping = await apiRequest(pingUrl, { timeout: 15000 });
          if (reportDevice) saveServerConfig({ lastDeviceReport: Date.now() });
          if (ping && ping.ok) {
            pingVersions = ping;
            noteServerVersions(ping);
          }
        } catch (pingErr) {
          if (pingErr && pingErr.code === 'db-quota') throw pingErr;
          // пинга нет (старый сервер) или он не ответил — идём обычным путём
        }

        // Справочники (товар, цена, точка) важнее расписания: продавец не должен
        // продавать по старой цене. Их тянем сразу — это десятки строк.
        var catalogIsNew = pingVersions && catalogChanged(cfg.catalogVer, pingVersions.collections);
        if (catalogIsNew) {
          options = Object.assign({}, options, { only: CATALOG_COLLECTIONS, pull: true });
          wantPull = true;
          pushOnly = false;
        } else if (pingVersions && Number(pingVersions.v) === Number(knownVersion && knownVersion.v) &&
            Number(pingVersions.d) === Number(knownVersion && knownVersion.d)) {
          ensureSyncState().lastSyncAt = Date.now();
          lastError = null;
          return { unchanged: true, pulled: 0, pushed: 0 };
        } else if (pingVersions) {
          // новое есть, но не критичное: покажем «есть новое» и дождёмся расписания
          serverHasNew.data = true;
          ensureSyncState().lastSyncAt = Date.now();
          lastError = null;
          return { unchanged: false, pending: true, pulled: 0, pushed: 0 };
        }
      }

      // Для каждой частичной выборки своя позиция. Общий курсор не
      // перескакивает продажи/расходы из-за обновления склада или справочников.
      var scope = options.only && options.only.length ? options.only.slice().sort().join(',') : '*';
      var scopedState = (cfg.pullState || {})[scope] || {};
      var continuation = !pushOnly && scopedState.page ? scopedState : null;
      var sinceSent = continuation ? continuation.since :
        (options.full ? 0 : (scope !== '*' && scopedState.done ? scopedState.cursor : (cfg.lastSync || 0)));
      // Однократная безопасная догрузка истории после перехода на v2.
      // Старый сервер игнорирует расширение; локальные записи не очищаются.
      var repairFromStart = continuation ? continuation.repair : (!scopedState.done || options.full === true);
      // Сколько страниц ещё можно догнать за этот проход (см. MAX_PULL_PAGES)
      var pagesLeft = Number(options.pagesLeft);
      if (!isFinite(pagesLeft) || pagesLeft <= 0) pagesLeft = MAX_PULL_PAGES;

      var payload = {
        // full: полный снимок с начала — так догоняем всё, что писали другие
        // устройства, даже если их отметки времени нас опередили
        since: sinceSent,
        changes: changes,
        deletions: deletions,
        deviceId: cfg.deviceId,
        stockAliasProtocol: 1,
        appVersion: appVersion(),
        platform: platformName()
      };
      if (pushOnly) payload.mode = 'push';
      if (options.only && options.only.length) payload.only = options.only;
      if (!pushOnly) {
        payload.versions = true;
        payload.pullProtocol = 2;
        payload.repairFromStart = repairFromStart;
        if (continuation) payload.pullPage = continuation.page;
      }

      var result = await apiRequest('/api/sync', { method: 'POST', body: payload });

      // Прокси иногда возвращает HTML со статусом 200. До проверки
      // ответа нельзя очищать очередь удалений и менять курсор.
      if (!result || result.ok === false || typeof result.cursor !== 'number' ||
          !isFinite(result.cursor) || result.cursor < 0 ||
          !validSyncLists(result.accepted) || !validSyncLists(result.rejected) ||
          !validSyncLists(result.changes) || !validSyncLists(result.deletions)) {
        throw new Error('Некорректный ответ сервера при синхронизации');
      }

      var precise = !pushOnly && result.pullProtocol === 2;
      if (precise) {
        var nextPage = result.nextPullPage;
        if (typeof result.pullCursor !== 'number' || !isFinite(result.pullCursor) || result.pullCursor < 0 ||
            (result.hasMore && (!nextPage || !isFinite(nextPage.after) ||
              typeof nextPage.id !== 'string' || !nextPage.id || SYNC_COLLECTIONS.indexOf(nextPage.collection) === -1 ||
              (continuation && JSON.stringify(continuation.page) === JSON.stringify(nextPage))))) {
          throw new Error('Сервер не передал следующую страницу данных');
        }
      }

      if (result.stockAliases) {
        Object.keys(result.stockAliases).forEach(function (from) {
          var to = result.stockAliases[from];
          var sentRow = (changes.stock || []).find(function (r) { return r.id === from; });
          var remote = ((result.changes || {}).stock || []).find(function (r) { return r.id === to; });
          if (typeof to !== 'string' || !to || from === to || !sentRow || !remote ||
              sentRow.pointId !== remote.pointId || sentRow.productId !== remote.productId) {
            throw new Error('Сервер не подтвердил объединение строки склада');
          }
        });
      }
      // сервер принял — фиксируем версии
      Object.keys(result.accepted || {}).forEach(function (collection) {
        var acceptedIds = result.accepted[collection] || [];
        if (collection === 'settings') return;
        var acceptedRecords = (changes[collection] || []).filter(function (r) {
          return acceptedIds.indexOf(r.id) !== -1;
        });
        markVersions(collection, acceptedRecords);
        // фото ушло вместе с записью — очередь можно чистить
        acceptedRecords.forEach(function (record) {
          if (record.photoPending) return;
          forgetPhotoPending(collection, record.id);
        });
      });
      rememberPhotoPending(deferredPhotos);
      var confirmedDeletions = {};
      Object.keys(deletions).forEach(function (collection) {
        var acceptedIds = (result.accepted && result.accepted[collection]) || [];
        var rejectedIds = (result.rejected && result.rejected[collection]) || [];
        confirmedDeletions[collection] = deletions[collection].filter(function (id) {
          return acceptedIds.indexOf(id) !== -1 || rejectedIds.indexOf(id) !== -1;
        });
      });
      pruneDeletions(confirmedDeletions);

      // отклонённые сервером записи (нет прав) не повторяем каждый раз
      var denied = 0;
      Object.keys(result.rejected || {}).forEach(function (collection) {
        var ids = result.rejected[collection] || [];
        if (!ids.length) return;
        denied += ids.length;
        var rejectedRecords = (changes[collection] || []).filter(function (r) {
          return ids.indexOf(r.id) !== -1;
        });
        markVersions(collection, rejectedRecords);
      });

      // Сервер объединяет новую локальную строку с уже известной парой.
      // Здесь только меняем локальный id, не удаляя журнал. Если кассир
      // успел пробить ещё чек до ответа, дополнительное движение сохранится
      // в объединённой записи и уйдёт в следующем запросе.
      var aliases = result.stockAliases || {};
      (Object.keys(aliases)).forEach(function (from) {
        var to = aliases[from];
        if (typeof to !== 'string' || !to || from === to) return;
        var remote = (result.changes.stock || []).find(function (r) { return r.id === to; });
        var pendingRow = (DB.stock || []).find(function (r) { return r.id === from; });
        var targetRow = (DB.stock || []).find(function (r) { return r.id === to; });
        if (!remote || !pendingRow || remote.pointId !== pendingRow.pointId || remote.productId !== pendingRow.productId) return;
        if (targetRow) {
          var merged = mergeStockRows(targetRow, Object.assign({}, pendingRow, {id:to}));
          merged.id = to;
          DB.stock = DB.stock.filter(function (r) { return r.id !== from; }).map(function (r) { return r.id === to ? merged : r; });
        } else pendingRow.id = to;
      });
      var applied = mergeCollections(result.changes, result.deletions);
      // своя запись: назначенные точки должны доехать без повторного входа
      if (applySelfUser(result.user)) applied++;
      if (!pushOnly) {
        var patch = {};
        if (precise) {
          var states = Object.assign({}, serverConfig().pullState || {});
          states[scope] = result.hasMore
            ? { since: sinceSent, repair: repairFromStart, page: result.nextPullPage, done: false }
            : { cursor: result.pullCursor, done: true };
          patch.pullState = states;
          if (scope === '*' && !result.hasMore) patch.lastPullAt = Date.now();
          if (!result.hasMore && result.collections) {
            if (scope === '*') patch.catalogVer = result.collections;
            else {
              patch.catalogVer = Object.assign({}, serverConfig().catalogVer || {});
              (options.only || []).forEach(function(c){
                if (result.collections[c]) patch.catalogVer[c] = result.collections[c];
              });
            }
            if (scope === '*' || (options.only && CATALOG_COLLECTIONS.every(function(c){return options.only.indexOf(c) !== -1;}))) {
              serverHasNew.catalog = false;
            }
          }
          if (scope === '*' && !result.hasMore) serverHasNew.data = false;
          else if (result.hasMore) serverHasNew.data = true;
        } else {
          // Совместимость со старым сервером в период обновления.
          patch.lastPullAt = Date.now();
          if (result.collections) patch.catalogVer = result.collections;
          if (options.only && options.only.length === CATALOG_COLLECTIONS.length) serverHasNew.catalog = false;
          serverHasNew.data = false;
        }
        saveServerConfig(patch);
        addReadRows(precise ? (Number(result.scanned) || applied) : applied);
      }
      // ссылки на снимки подтягиваем следом, понемногу, чтобы не тормозить синхронизацию
      if (applied) setTimeout(function () { pullPhotoLinks(3); }, 800);

      var newScope = result.user && cfg.user && scopeIdentity(result.user) !== scopeIdentity(cfg.user);
      var syncPatch = { user: result.user || cfg.user };
      if (!precise && !pushOnly) {
        syncPatch.lastSync = result.cursor;
        syncPatch.serverVersion = result.version || null;
      } else if (precise && scope === '*' && !result.hasMore) {
        syncPatch.lastSync = result.cursor;
        syncPatch.serverVersion = result.version || null;
      }
      saveServerConfig(syncPatch);
      if (newScope) setTimeout(function () { syncNow({ silent: true, full: true, pull: true }); }, 700);
      ensureSyncState().lastSyncAt = Date.now();
      lastError = null;
      retryTries = 0;
      clearTimeout(retryTimer);
      retryTimer = null;
      saveDB();

      var summary = {
        pushed: result.written || 0,
        pulled: applied,
        rejected: result.rejected || {},
        denied: denied,
        hasMore: !!result.hasMore
      };

      if (!options.silent) {
        if (denied) toast('Сервер отклонил ' + denied + ' ' + (denied === 1 ? 'запись' : 'записей') + ': недостаточно прав', 'warn', 5200);
        else if (summary.pushed || summary.pulled) toast('Синхронизировано: отправлено ' + summary.pushed + ', получено ' + summary.pulled, 'success');
        else toast('Данные актуальны', 'info');
      }
      window.dispatchEvent(new CustomEvent('pos:sync', { detail: summary }));

      // Сервер отдаёт данные порциями (PULL_LIMIT строк). После ответа «есть ещё»
      // нужно просить СЛЕДУЮЩУЮ порцию данных, а не «только отправку»: иначе
      // догон обрывается на первой странице, и всё остальное приезжает лишь
      // по одной порции за проход (то есть часами и сутками).
      if (result.hasMore && !pushOnly) {
        var nextSince = Number(result.cursor) || 0;
        var pageMoved = nextSince > Number(sinceSent || 0);
        if ((precise || pageMoved) && pagesLeft > 1) {
          // force не передаём намеренно: предохранитель дневного бюджета должен
          // останавливать и догон, иначе одна вкладка вычитает базу в цикле
          setTimeout(function () {
            syncNow({ silent: true, pull: true, only: options.only, pagesLeft: pagesLeft - 1 });
          }, 400);
        } else if (precise && pagesLeft <= 1) {
          // Большая база не блокирует кассу: сохранённая позиция будет
          // продолжена отдельной bounded-порцией автоматически через минуту.
          serverHasNew.data = true;
          setTimeout(function () {
            if (document.visibilityState === 'visible') syncNow({ silent: true, pull: true, only: options.only });
          }, 60000);
        } else {
          // предел страниц за проход или курсор не сдвинулся: остаток заберём
          // следующим проходом и честно покажем «на сервере есть новое»
          serverHasNew.data = true;
        }
      }
      if (trimmed) setTimeout(function () { syncNow({ silent: true, push: true }); }, 1200);
      return summary;
    } catch (err) {
      lastError = err.networkError && err.host ? err.message + ' (' + err.host + ')' : err.message;
      if (err.code === 'db-quota') {
        // сервер жив, просто кончился дневной лимит базы: не долбим его каждую минуту
        quotaUntil = (err.data && Number(err.data.resetAt)) || (Date.now() + 60 * 60 * 1000);
        lastError = err.message;
      }
      if (err.status === 401) {
        saveServerConfig({ token: '' });
        lastError = 'Сессия сервера истекла — войдите заново';
      }
      window.dispatchEvent(new CustomEvent('pos:sync-error', { detail: { message: lastError } }));
      if (!options.silent) toast(lastError, 'error', 4600);
      // лимит базы и истёкшая сессия сами не рассосутся — их не долбим
      if (err.code !== 'db-quota' && err.status !== 401) scheduleRetry();
      return { error: lastError };
    } finally {
      syncInFlight = false;
    }
  }

  function scheduleSync(delay) {
    if (!isServerConfigured() || !serverConfig().autoSync) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncNow({ silent: true }); }, delay || 2500);
  }

  /* Неудачная отправка повторяется сама: 15 с, 30 с, 60 с, 120 с.
     Раньше после ошибки ждали обычного опроса (до 5 минут) — из-за этого
     казалось, что «данные не отправляются». */
  var retryTries = 0;
  var retryTimer = null;

  function scheduleRetry() {
    if (!isServerConfigured() || !isOnline() || Date.now() < quotaUntil) return;
    if (retryTries >= 6) return;
    retryTries++;
    var delay = Math.min(120000, 15000 * Math.pow(2, retryTries - 1));
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (!isOnline() || document.visibilityState !== 'visible') return;
      syncNow({ silent: true });
    }, delay);
  }

  function startAutoSync() {
    if (autoTimer) clearInterval(autoTimer);

    // При запуске догоняем всё, что накопилось: телефон, компьютер и сайт
    // должны показывать одно и то же. Полный снимок с нуля — только когда
    // локальная база пустая (новое устройство, переустановка). Иначе идём
    // по курсору: это одна-две порции вместо чтения всей базы заново.
    if (isServerConfigured() && isOnline()) {
      lastFullPull = Date.now();
      var startCfg = serverConfig();
      var emptyBase = !((DB.sales || []).length || (DB.products || []).length || (DB.points || []).length);
      syncNow({ silent: true, pull: true, full: emptyBase || !startCfg.lastSync });
    }

    // Опрос подстраивается под сеть и активность. Каждый такой опрос — это
    // либо отправка своих изменений (записи, дешёво), либо пинг на 2 строки.
    // Данные с сервера забираются отдельно, по расписанию из настроек.
    function syncInterval() {
      var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
      var type = conn && conn.effectiveType ? String(conn.effectiveType) : '';
      if (type.indexOf('2g') !== -1) return 15 * 60 * 1000;      // 2G — 15 минут
      var idle = Date.now() - lastUserAction > 5 * 60 * 1000;
      if (idle) return 15 * 60 * 1000;                            // никто не трогал — 15 минут
      return PUSH_EVERY;                                          // обычная работа — 5 минут
    }

    function tick() {
      if (document.visibilityState !== 'visible' || !isServerConfigured() || !isOnline()) return;
      // решение «отправлять или забирать» принимает syncNow по расписанию
      syncNow({ silent: true });
    }

    // сами себя переносим: интервал пересчитывается после каждого опроса
    function schedule() {
      clearTimeout(autoTimer);
      autoTimer = setTimeout(function () {
        tick();
        schedule();
      }, syncInterval());
    }
    schedule();

    // Ночная сверка: один полный снимок в сутки, когда никто не работает.
    // К утру на всех устройствах гарантированно одинаковые цифры.
    function scheduleNightly() {
      var now = new Date();
      var next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 3, 0, 0, 0);
      if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
      // разброс до 40 минут, чтобы 20 устройств не ударили в сервер одновременно
      var delay = next.getTime() - now.getTime() + Math.floor(Math.random() * 40 * 60 * 1000);
      clearTimeout(nightTimer);
      nightTimer = setTimeout(function () {
        if (isServerConfigured() && isOnline()) {
          syncNow({ silent: true, full: true, pull: true });
        }
        scheduleNightly();
      }, delay);
    }
    scheduleNightly();
    startCatalogWatch();

    ['click', 'keydown', 'touchstart'].forEach(function (name) {
      window.addEventListener(name, function () { lastUserAction = Date.now(); }, { passive: true });
    });

    window.addEventListener('online', function () {
      if (isServerConfigured()) {
        toast('Интернет появился — синхронизируем данные', 'info');
        syncNow({ silent: true });
      }
    });
    window.addEventListener('offline', function () {
      if (isServerConfigured()) toast('Нет интернета — работаем офлайн', 'warn');
    });
    var lastVisibleSync = 0;
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !isServerConfigured()) return;
      if (Date.now() - lastVisibleSync < 60000) return;
      lastVisibleSync = Date.now();
      syncNow({ silent: true });
    });
  }

  /* ---------- вход и регистрация через сервер ---------- */

  var ROLE_RANK = { seller: 1, dev: 2, admin: 3 };

  function roleRank(role) {
    return ROLE_RANK[role] || 0;
  }

  async function localUserFromServer(serverUser, password, opts) {
    opts = opts || {};
    var local = DB.users.find(function (u) { return u.id === serverUser.id; }) ||
      findUserByUsername(serverUser.username);
    var localPass = password ? await hashPassword(password) : null;

    if (local) {
      local.fullName = serverUser.fullName || local.fullName;
      local.username = serverUser.username || local.username;
      var nextRole = serverUser.role || local.role;
      // при переносе старого локального аккаунта не понижаем права на этом устройстве
      if (opts.keepRole && roleRank(local.role) > roleRank(nextRole)) nextRole = local.role;
      local.role = nextRole;
      if (serverUser.pointIds !== undefined) {
        var serverPoints = serverUser.pointIds || [];
        // при переносе аккаунта не стираем точки, назначенные администратором на этом устройстве
        if (opts.keepPoints && !serverPoints.length && Array.isArray(local.pointIds) && local.pointIds.length) {
          serverPoints = local.pointIds;
        }
        local.pointIds = serverPoints;
      }
      local.pointId = serverUser.pointId !== undefined ? serverUser.pointId : local.pointId;
      if ((!local.pointIds || !local.pointIds.length) && local.pointId) local.pointIds = [local.pointId];
      local.workStart = serverUser.workStart !== undefined ? serverUser.workStart : local.workStart;
      local.workEnd = serverUser.workEnd !== undefined ? serverUser.workEnd : local.workEnd;
      local.id = serverUser.id;
      local.updatedAt = serverUser.updatedAt || Date.now();
      if (localPass) local.pass = localPass;
      return local;
    }

    var created = {
      id: serverUser.id,
      fullName: serverUser.fullName,
      username: serverUser.username,
      pass: localPass,
      role: serverUser.role || 'seller',
      pointIds: Array.isArray(serverUser.pointIds) ? serverUser.pointIds : (serverUser.pointId ? [serverUser.pointId] : []),
      pointId: serverUser.pointId || null,
      workStart: serverUser.workStart || '',
      workEnd: serverUser.workEnd || '',
      createdAt: serverUser.createdAt || Date.now(),
      updatedAt: serverUser.updatedAt || Date.now()
    };
    DB.users.push(created);
    return created;
  }

  /**
   * Совпадает ли пароль с локальной учётной записью на этом устройстве.
   * Нужно, чтобы перенести старый аккаунт на сервер без пересоздания.
   */
  async function localAccountMatches(username, password) {
    if (typeof findUserByUsername !== 'function' || typeof hashPassword !== 'function') return null;
    var local = findUserByUsername(username);
    if (!local || !local.pass) return null;
    var hash = null;
    try { hash = await hashPassword(password); } catch (e) { return null; }
    return hash === local.pass ? local : null;
  }

  /* Коллекции, где записи ссылаются на сотрудника по userId */
  var USER_REF_COLLECTIONS = ['sales', 'saleChanges', 'expenses', 'time', 'stockChecks', 'supplies', 'stock'];

  /**
   * После переноса аккаунта у пользователя появляется серверный id.
   * Переписываем ссылки в старых записях, чтобы история не потеряла продавца.
   */
  function remapUserId(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return 0;
    var changed = 0;
    USER_REF_COLLECTIONS.forEach(function (collection) {
      var rows = Array.isArray(DB[collection]) ? DB[collection] : [];
      rows.forEach(function (row) {
        if (row && row.userId === oldId) { row.userId = newId; changed++; }
      });
    });
    if (DB.session && DB.session.userId === oldId) DB.session.userId = newId;
    if (DB.settings && DB.settings.lastUserId === oldId) DB.settings.lastUserId = newId;
    return changed;
  }

  /**
   * Аккаунт был создан на устройстве до подключения сервера: человек вводит тот же
   * логин и пароль — сервер такого пользователя не знает. Создаём его на сервере
   * с тем же паролем и входим, роль на устройстве не понижаем.
   */
  async function adoptLocalAccount(username, password, options) {
    options = options || {};
    var local = await localAccountMatches(username, password);
    if (!local) return null;

    var result;
    try {
      result = await apiRequest('/api/register', {
        method: 'POST',
        auth: false,
        timeout: 15000,
        body: {
          fullName: local.fullName || username,
          username: String(username).trim(),
          password: password
        }
      });
    } catch (err) {
      if (err.status === 409) {
        var conflict = new Error('Этот логин уже есть на сервере с другим паролем. Попросите администратора сбросить пароль');
        conflict.status = 409;
        conflict.code = 'username-taken';
        throw conflict;
      }
      throw err;
    }

    saveServerConfig({
      token: result.token,
      user: result.user,
      connectedAt: Date.now()
    });

    var oldId = local.id;
    var merged = await localUserFromServer(result.user, password, { keepRole: true, keepPoints: true });
    // старые продажи, расходы и смены ссылались на локальный id
    remapUserId(oldId, merged.id);
    setSession(merged.id);
    markVersions('users', [merged]);
    saveDB();

    // точки, назначенные администратором на устройстве, отправляем на сервер
    if (Array.isArray(merged.pointIds) && merged.pointIds.length) {
      try {
        var pointsRes = await apiRequest('/api/users/update', {
          method: 'POST',
          body: {
            userId: merged.id,
            fullName: merged.fullName,
            username: merged.username,
            role: result.user.role,
            pointIds: merged.pointIds,
            pointId: merged.pointId || merged.pointIds[0] || null,
            workStart: merged.workStart || '',
            workEnd: merged.workEnd || ''
          }
        });
        if (pointsRes && pointsRes.user) {
          if (pointsRes.user.updatedAt) merged.updatedAt = pointsRes.user.updatedAt;
          markVersions('users', [merged]);
        }
      } catch (e) { /* не критично: точки останутся локально до следующего сохранения */ }
    }

    if (typeof options.onAdopt === 'function') {
      options.onAdopt({
        local: local,
        server: result.user,
        serverRole: result.user.role,
        keptRole: roleRank(local.role) > roleRank(result.user.role || '')
      });
    }

    await syncNow({ silent: true });
    return merged;
  }

  async function serverLogin(username, password, options) {
    options = options || {};
    var result;
    try {
      result = await apiRequest('/api/login', {
        method: 'POST',
        auth: false,
        timeout: 15000,
        body: { username: username, password: password }
      });
    } catch (err) {
      // сервер не знает такой логин, но на устройстве он есть с этим паролем —
      // переносим аккаунт на сервер, чтобы не заставлять регистрироваться заново
      if (err.status === 401 && options.adopt !== false) {
        var adopted = await adoptLocalAccount(username, password, options);
        if (adopted) return adopted;
      }
      throw err;
    }
    saveServerConfig({
      token: result.token,
      user: result.user,
      connectedAt: Date.now()
    });

    var local = await localUserFromServer(result.user, password);
    setSession(local.id);
    markVersions('users', [local]);
    saveDB();

    await syncNow({ silent: true });
    return local;
  }

  /**
   * Серверный пользователь по логину. Нужен, когда локальная запись и запись в D1
   * разошлись по id (например, сотрудников залили в базу SQL-скриптом).
   */
  async function serverUserByUsername(username) {
    var needle = String(username || '').trim().toLowerCase();
    if (!needle) return null;
    try {
      var snapshot = await serverSnapshot();
      var users = (snapshot && snapshot.collections && snapshot.collections.users) || [];
      for (var i = 0; i < users.length; i++) {
        if (String(users[i] && users[i].username || '').trim().toLowerCase() === needle) return users[i];
      }
    } catch (e) { /* нет прав или нет сети — просто не нашли */ }
    return null;
  }

  /**
   * Связывает локальную запись сотрудника с его записью на сервере:
   * id становится серверным, старые ссылки (продажи, смены) переписываются,
   * локальные дубли с тем же логином убираются.
   */
  function linkLocalUser(localId, serverUser) {
    if (!localId || !serverUser || !serverUser.id) return null;
    var local = DB.users.find(function (u) { return u.id === localId; });
    if (!local) return null;

    if (local.id !== serverUser.id) {
      local.id = serverUser.id;
      remapUserId(localId, serverUser.id);
    }
    if (serverUser.fullName) local.fullName = serverUser.fullName;
    if (serverUser.role) local.role = serverUser.role;
    if (serverUser.pointIds !== undefined) local.pointIds = serverUser.pointIds || [];
    if (serverUser.pointId !== undefined) local.pointId = serverUser.pointId;
    if (serverUser.workStart !== undefined) local.workStart = serverUser.workStart;
    if (serverUser.workEnd !== undefined) local.workEnd = serverUser.workEnd;
    if (serverUser.updatedAt) local.updatedAt = serverUser.updatedAt;

    // локальные дубли с тем же логином больше не нужны
    var username = String(local.username || '').trim().toLowerCase();
    DB.users = DB.users.filter(function (u) {
      if (u === local) return true;
      if (String(u.username || '').trim().toLowerCase() !== username) return true;
      remapUserId(u.id, local.id);
      return false;
    });

    if (DB.session && DB.session.userId === localId) DB.session.userId = local.id;
    markVersions('users', [local]);
    saveDB();
    return local;
  }

  /**
   * Сохраняет сотрудника на сервере, даже если по id он там ещё не заведён:
   * ищет по логину и связывает записи, а если и логина нет — создаёт (нужен пароль).
   * Возвращает { user, created, linked }.
   */
  async function ensureServerUser(data) {
    if (!isServerConfigured()) return { skipped: true };

    function tryUpdate(userId) {
      return updateServerUser({
        userId: userId,
        fullName: data.fullName,
        username: data.username,
        role: data.role,
        pointIds: data.pointIds,
        pointId: data.pointId,
        workStart: data.workStart,
        workEnd: data.workEnd,
        password: data.password || ''
      });
    }

    try {
      var res = await tryUpdate(data.userId);
      return { user: res && res.user, created: false, linked: false };
    } catch (err) {
      if (err.status !== 404 && err.status !== 409) throw err;

      var existing = await serverUserByUsername(data.username);
      if (existing && existing.id && existing.id !== data.userId) {
        var res2 = await tryUpdate(existing.id);
        return { user: (res2 && res2.user) || existing, created: false, linked: true };
      }
      if (err.status === 409) throw err;
      if (existing && existing.id === data.userId) throw err;

      if (!data.password) {
        var missing = new Error('Сотрудник ещё не заведён на сервере — укажите пароль, чтобы создать его там');
        missing.code = 'server-user-missing';
        missing.status = 404;
        throw missing;
      }
      var createdRes = await createServerUser(data);
      return { user: createdRes && createdRes.user, created: true, linked: false };
    }
  }

  async function serverRegister(data) {
    var result = await apiRequest('/api/register', {
      method: 'POST',
      auth: false,
      timeout: 15000,
      body: { fullName: data.fullName, username: data.username, password: data.password }
    });
    saveServerConfig({
      token: result.token,
      user: result.user,
      connectedAt: Date.now()
    });

    var local = await localUserFromServer(result.user, data.password);
    setSession(local.id);
    markVersions('users', [local]);
    saveDB();

    await syncNow({ silent: true });
    return local;
  }

  function serverLogout() {
    saveServerConfig({ token: '', user: null });
  }

  async function changeServerPassword(currentPassword, newPassword) {
    if (!isServerConfigured()) return { skipped: true };
    return apiRequest('/api/password', {
      method: 'POST',
      body: { currentPassword: currentPassword, newPassword: newPassword }
    });
  }

  async function createServerUser(data) {
    if (!isServerConfigured()) return { skipped: true };
    return apiRequest('/api/users', {
      method: 'POST',
      body: {
        fullName: data.fullName,
        username: data.username,
        password: data.password,
        role: data.role || 'seller',
        pointIds: Array.isArray(data.pointIds) ? data.pointIds : (data.pointId ? [data.pointId] : []),
        pointId: data.pointId || null,
        workStart: data.workStart || '',
        workEnd: data.workEnd || ''
      }
    });
  }

  async function createSharedUser(data) {
    var cfg = serverConfig();
    if (!cfg.url) {
      if (!cfg.offlineOnly) throw new Error('Сервер не подключён — войдите заново');
      return { user: await createUser(data), localOnly: true };
    }
    if (!isServerConfigured()) throw new Error('Сессия сервера не открыта — войдите заново под администратором');
    if (!isOnline()) throw new Error('Нет интернета — подключитесь к серверу, чтобы создать сотрудника');
    var result = await createServerUser(data);
    if (!result || !result.ok || !result.user || !result.user.id ||
        String(result.user.username || '').toLowerCase() !== String(data.username || '').trim().toLowerCase()) {
      throw new Error('Сервер не подтвердил создание сотрудника');
    }
    // Сначала подтверждение сервера, затем локальная копия с его id.
    // Токен и текущая сессия администратора при этом не меняются.
    var user = await localUserFromServer(result.user, data.password);
    markVersions('users', [user]);
    saveDB();
    return {user: user, localOnly: false};
  }

  async function updateServerUser(data) {
    if (!isServerConfigured()) return { skipped: true };
    return apiRequest('/api/users/update', {
      method: 'POST',
      body: {
        userId: data.userId,
        fullName: data.fullName,
        username: data.username,
        role: data.role,
        pointIds: Array.isArray(data.pointIds) ? data.pointIds : (data.pointId ? [data.pointId] : []),
        pointId: data.pointId || null,
        workStart: data.workStart || '',
        workEnd: data.workEnd || '',
        password: data.password || ''
      }
    });
  }

  async function resetUserPassword(userId, newPassword) {
    if (!isServerConfigured()) return { skipped: true };
    return apiRequest('/api/users/password', {
      method: 'POST',
      body: { userId: userId, newPassword: newPassword }
    });
  }

  function syncStatus() {
    var cfg = serverConfig();
    return {
      configured: !!(cfg.url && cfg.token),
      url: cfg.url,
      defaultUrl: DEFAULT_SERVER_URL,
      defaultServer: !!cfg.url && cfg.url === DEFAULT_SERVER_URL,
      offlineOnly: !!cfg.offlineOnly,
      hasToken: !!cfg.token,
      lastSync: cfg.lastSync || 0,
      lastSyncAt: (DB._sync && DB._sync.lastSyncAt) || 0,
      pending: isServerConfigured() ? pendingCount() : 0,
      online: isOnline(),
      autoSync: cfg.autoSync !== false,
      readOnly: cfg.readOnly === true,
      error: lastError,
      quotaPaused: Date.now() < quotaUntil,
      quotaUntil: quotaUntil,
      pullEvery: cfg.pullEvery,
      lastPullAt: cfg.lastPullAt || 0,
      readRows: readRowsToday(),
      readLimit: READ_HARD_LIMIT,
      budgetLevel: budgetState().level,
      serverHasNew: { catalog: !!serverHasNew.catalog, data: !!serverHasNew.data }
    };
  }

  /**
   * Выручка по точкам за промежуток — по серверным чекам.
   * Нужна для сверки с тем, что видит устройство (раздел «Проверка»).
   * Продавцу сервер вернёт только его точки.
   */
  async function revenueRange(from, to) {
    var query = '/api/revenue?from=' + Math.round(Number(from) || 0) + '&to=' + Math.round(Number(to) || 0);
    return apiRequest(query, { timeout: 25000 });
  }

  /**
   * Приблизительный расход лимита базы за сегодня (по данным сервера).
   * Нужен, чтобы в «Проверке» было видно «сегодня 2% лимита», а не сюрприз вечером.
   */
  async function budget() {
    return apiRequest('/api/budget', { timeout: 15000 });
  }

  /**
   * Полный снимок сервера — постранично, по коллекциям.
   *
   * Раньше сервер отдавал всё разом с LIMIT 20000: когда записей стало больше,
   * клиент получал обрезанный снимок и терял старые продажи. Теперь идём
   * страницами до конца. Если хотя бы одна страница не пришла — бросаем ошибку,
   * и вызывающий код ничего не меняет (лучше без обновления, чем с половиной).
   */
  async function serverSnapshot(onProgress) {
    var head = await apiRequest('/api/bootstrap', { timeout: 20000 });
    if (!head || !head.paged) {
      // старый сервер — отдаёт всё разом
      var legacyChanges = (head && head.changes) || {};
      return {
        users: legacyChanges.users || [],
        collections: legacyChanges,
        serverTime: (head && head.serverTime) || Date.now(),
        legacy: true,
        pages: 1
      };
    }
    var names = head.collections || [];
    var limit = Number(head.limit) || 500;
    var collections = {};
    var pages = 0;

    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var out = [];
      var after = 0;
      var afterId = '';
      for (var guard = 0; guard < 500; guard++) {
        var query = '/api/bootstrap?collection=' + encodeURIComponent(name) +
          '&limit=' + limit +
          (after ? '&after=' + after + '&afterId=' + encodeURIComponent(afterId) : '');
        var page = await apiRequest(query, { timeout: 30000 });
        if (!page || !page.ok) throw new Error('Не удалось получить «' + name + '» с сервера');
        var chunk = (page.changes && page.changes[name]) || [];
        out = out.concat(chunk);
        pages++;
        if (onProgress) onProgress(name, out.length);
        if (!page.hasMore) break;
        if (!page.next) throw new Error('Сервер не отдал продолжение для «' + name + '»');
        after = page.next.after;
        afterId = page.next.afterId;
      }
      collections[name] = out;
    }
    return {
      users: collections.users || [],
      collections: collections,
      serverTime: head.serverTime || Date.now(),
      pages: pages
    };
  }

  /**
   * Приводит локальные данные к состоянию сервера: берём полный снимок
   * (/api/bootstrap, только чтение) и заменяем коллекции целиком.
   * На сервер при этом ничего не отправляется: все записи помечаются как уже
   * синхронизированные, поэтому дописывать в базу сервера нечего.
   */
  /**
   * Приводит локальные данные к серверным — СЛИЯНИЕМ, а не заменой.
   *
   * Правила:
   *   • записей на сервере больше нет в снимке → локальную всё равно оставляем
   *     (сервер ничего не удаляет этим путём; удаления приходят надгробиями);
   *   • локальная запись новее серверной → остаётся локальная и уйдёт отправкой;
   *   • полученное с сервера помечаем как синхронизированное, чтобы не гонять обратно.
   * Поэтому даже неполный снимок не может «стереть» старые продажи.
   */
  async function applyServerSnapshot() {
    var snapshot = await serverSnapshot();
    var collections = snapshot.collections || {};
    var state = ensureSyncState();
    var report = {};
    var empty = [];
    var added = 0, updated = 0, kept = 0;

    SYNC_COLLECTIONS.forEach(function (collection) {
      var incoming = collections[collection];
      if (!Array.isArray(incoming)) { empty.push(collection); return; }

      if (collection === 'settings') {
        var server = incoming[0];
        if (server) {
          var copy = Object.assign({}, server);
          delete copy.id;
          DB.settings = Object.assign({}, DB.settings, copy);
        }
        state.versions.settings = { app: (server && (server.updatedAt || server.createdAt)) || 0 };
        report.settings = 1;
        return;
      }

      var local = Array.isArray(DB[collection]) ? DB[collection] : [];
      var byId = {};
      local.forEach(function (row) { if (row && row.id) byId[row.id] = row; });

      var serverIds = {};
      var merged = [];

      incoming.forEach(function (serverRow) {
        if (!serverRow || !serverRow.id) return;
        serverIds[serverRow.id] = true;
        var mine = byId[serverRow.id];
        var serverStamp = serverRow.updatedAt || serverRow.createdAt || 0;
        if (mine) {
          var myStamp = mine.updatedAt || mine.createdAt || 0;
          if (myStamp > serverStamp) {
            // наше новее — оставляем и отправим следующим проходом
            merged.push(mine);
            kept++;
            return;
          }
          var row = Object.assign({}, serverRow);
          if (collection === 'users' && mine.pass && !row.pass) row.pass = mine.pass;
          merged.push(row);
          markVersions(collection, [row]);
          updated++;
          return;
        }
        merged.push(serverRow);
        markVersions(collection, [serverRow]);
        added++;
      });

      // записи, которых не было в снимке, сохраняем как есть
      local.forEach(function (row) {
        if (!row || !row.id) return;
        if (serverIds[row.id]) return;
        merged.push(row);
        kept++;
      });

      DB[collection] = merged;
      report[collection] = merged.length;
    });

    // Метки удалений НЕ стираем: если запись удалили локально, сервер должен
    // узнать об этом. Повторная отправка безопасна — она идемпотентна.
    if (DB.session && Array.isArray(DB.users) && DB.users.length) {
      var stillThere = DB.users.some(function (u) { return u.id === DB.session.userId; });
      if (!stillThere) DB.session = null;
    }
    saveDB();
    return {
      report: report,
      empty: empty,
      added: added,
      updated: updated,
      kept: kept,
      pages: snapshot.pages || 1,
      serverTime: snapshot.serverTime
    };
  }

  /**
   * Автоматическое получение данных при старте, после входа и после обновления.
   * Если локальная база пустая (новый телефон, свежая установка, чистка места),
   * заменяем её серверной целиком. Иначе — полный снимок со слиянием.
   * Кнопка в настройках остаётся, но больше не нужна для обычной работы.
   */
  async function ensureServerData(options) {
    options = options || {};
    if (!isServerConfigured()) return { skipped: true, reason: 'server-off' };
    if (!isOnline()) return { skipped: true, reason: 'offline' };

    var localEmpty = !((DB.products || []).length || (DB.points || []).length || (DB.sales || []).length);
    if (localEmpty) {
      try {
        var res = await applyServerSnapshot();
        var report = res.report || {};
        var got = (report.products || 0) + (report.points || 0) + (report.sales || 0) + (report.users || 0);
        if (got) {
          if (!options.silent && window.toast) toast('Данные загружены с сервера', 'success');
          window.dispatchEvent(new CustomEvent('pos:sync', { detail: { pulled: got, replaced: true } }));
          return { applied: got, replaced: true };
        }
        return { applied: 0, replaced: false };
      } catch (e) {
        // нет входа на сервер или сеть легла — идём обычным путём, он аккуратнее сообщит причину
      }
    }
    // База не пустая: не читаем её заново с нуля — догоняем по курсору
    // (полный снимок выше нужен только новому устройству)
    return syncNow({ silent: options.silent !== false, pull: true });
  }

  /**
   * Возвращает фотографии товаров с сервера, если локально их нет
   * (например, когда-то освобождали место). Ничего не удаляет и не меняет
   * на сервере: только читает и восстанавливает локальные снимки.
   */
  async function restoreProductPhotos() {
    var snapshot = await serverSnapshot();
    var incoming = (snapshot.collections && snapshot.collections.products) || [];
    var localById = {};
    (DB.products || []).forEach(function (product) { localById[product.id] = product; });

    var restored = 0;
    incoming.forEach(function (serverProduct) {
      var local = localById[serverProduct.id];
      if (!local || !serverProduct.photo || local.photo) return;
      local.photo = serverProduct.photo;
      delete local.photoPruned;
      restored++;
    });
    if (restored) saveDB();
    return restored;
  }

  /**
   * Удаление записей сотрудников на сервере. Само удаление уходит
   * меткой (tombsone) в следующей синхронизации — восстановимо из копии.
   */
  function markServerUsersDeleted(ids) {
    var done = [];
    (ids || []).forEach(function (id) {
      if (!id) return;
      markDeleted('users', id);
      done.push(id);
    });
    return done;
  }

  async function deleteServerUsers(ids) {
    var list = markServerUsersDeleted(ids);
    if (!list.length) return { removed: 0 };
    await syncNow({ silent: true });
    return { removed: list.length, ids: list };
  }

  /* ---------- глобальные хуки ---------- */

  // Любая правка справочников (сотрудники, точки, привязки товаров, настройки)
  // проходит через saveDB. Ловим её здесь, чтобы не трогать каждый обработчик.
  (function watchCatalogSaves() {
    var original = window.saveDB;
    if (typeof original !== 'function' || original.__catalogWrapped) return;
    var wrapped = function () {
      var result = original.apply(this, arguments);
      try { noteCatalogTouched(); } catch (e) { /* отпечаток не критичен */ }
      return result;
    };
    wrapped.__catalogWrapped = true;
    window.saveDB = wrapped;
    try { lastCatalogSignature = catalogSignature(); } catch (e) { lastCatalogSignature = null; }
  })();

  window.POS_API = {
    serverConfig: serverConfig,
    saveServerConfig: saveServerConfig,
    isServerConfigured: isServerConfigured,
    isDefaultServer: isDefaultServer,
    defaultServerUrl: DEFAULT_SERVER_URL,
    directServerUrl: DIRECT_SERVER_URL,
    siteBase: SITE_BASE,
    serverUrl: serverUrl,
    testServer: testServer,
    diagnose: diagnose,
    apiRequest: apiRequest,
    syncNow: syncNow,
    scheduleSync: scheduleSync,
    startAutoSync: startAutoSync,
    syncStatus: syncStatus,
    slowNetwork: slowNetwork,
    pullPhotoLinks: pullPhotoLinks,
    noteCatalogTouched: noteCatalogTouched,
    startCatalogWatch: startCatalogWatch,
    catalogSignature: catalogSignature,
    catalogVersionNow: catalogVersionNow,
    setPullEvery: function (value) {
      return saveServerConfig({ pullEvery: Math.max(0, Number(value) || 0) });
    },
    readRowsToday: readRowsToday,
    photosOff: function () { return photosOff; },
    devices: function () { return apiRequest('/api/devices', { timeout: 20000 }); },
    appVersion: appVersion,
    platformName: platformName,
    pendingCount: pendingCount,
    pendingDetails: pendingDetails,
    markVersions: markVersions,
    markDeleted: markDeleted,
    mergeCollections: mergeCollections,
    applySelfUser: applySelfUser,
    serverLogin: serverLogin,
    adoptLocalAccount: adoptLocalAccount,
    remapUserId: remapUserId,
    serverSnapshot: serverSnapshot,
    revenueRange: revenueRange,
    budget: budget,
    ensureServerData: ensureServerData,
    restoreProductPhotos: restoreProductPhotos,
    applyServerSnapshot: applyServerSnapshot,
    markServerUsersDeleted: markServerUsersDeleted,
    deleteServerUsers: deleteServerUsers,
    serverUserByUsername: serverUserByUsername,
    linkLocalUser: linkLocalUser,
    ensureServerUser: ensureServerUser,
    localAccountMatches: localAccountMatches,
    serverRegister: serverRegister,
    serverLogout: serverLogout,
    changeServerPassword: changeServerPassword,
    resetUserPassword: resetUserPassword,
    createServerUser: createServerUser,
    createSharedUser: createSharedUser,
    updateServerUser: updateServerUser,
    isOnline: isOnline,
    scheduleRetry: scheduleRetry
  };

  // автосинхронизация после любых изменений данных
  var originalSaveDB = window.saveDB;
  window.saveDB = function () {
    var result = originalSaveDB.apply(this, arguments);
    if (isServerConfigured() && serverConfig().autoSync) scheduleSync(1200);
    return result;
  };

  window.addEventListener('pos:storage-error', function () { /* уже обрабатывается в ui.js */ });
})();
