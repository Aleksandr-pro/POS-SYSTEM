/* ============================================================
   POS Контроль — обновление приложения на телефоне
   ------------------------------------------------------------
   Зачем: точка может неделями работать на старой версии, а чеки,
   склад и отчёты должны совпадать у всех. Приложение само спрашивает
   у сайта файл version.json — какая версия сейчас актуальна и откуда
   её взять — и показывает уведомление устаревшим копиям.

   Как ведёт себя:
     • вышла новая версия → сверху полоса «Доступно обновление»
       с обратным отсчётом (3 минуты — успеть закрыть текущий чек);
     • отсчёт закончился → экран блокируется: работать можно только
       после обновления (кнопка «Обновить сейчас» или «Скачать APK»);
     • нет интернета, сайт недоступен или версия та же → ничего не
       показываем и работаем дальше: касса не встаёт из-за связи;
     • на компьютере (Windows) уведомление не показывается — только телефон;
     • если обновление не применяется три раза подряд (сломанная ссылка,
       нет прав на установку APK), появляется выход «продолжить на 30 минут»:
       лучше поработать на старой версии, чем оставить точку без кассы.

   Публичный API: window.POSUpdate = { start, check, state, apply, snooze }
   ============================================================ */
(function () {
  'use strict';

  var CHECK_EVERY_MS = 15 * 60 * 1000;     // спрашиваем версию раз в 15 минут
  var MIN_GAP_MS = 2 * 60 * 1000;          // не чаще раза в 2 минуты
  var MANIFEST_TIMEOUT = 12000;            // сайт молчит — не ждём дольше
  var GRACE_DEFAULT_SEC = 180;             // 3 минуты на текущую продажу
  var SNOOZE_MS = 30 * 60 * 1000;          // выход «продолжить» — на 30 минут
  var ESCAPE_AFTER_FAILS = 3;              // после трёх неудач показываем выход
  var STORE_KEY = 'poskontrol_update_v1';

  var state = {
    started: false,
    checking: false,
    checkedAt: 0,
    latest: null,        // манифест с сайта
    banner: null,        // полоса предупреждения
    overlay: null,       // блокирующий экран
    timer: null,
    graceLeft: 0,
    blocked: false,
    attempts: 0,
    message: '',
    reloading: false
  };

  /* ---------- настройки и устройство ---------- */

  function config() {
    return (typeof APP_CONFIG === 'object' && APP_CONFIG) ? APP_CONFIG : {};
  }

  /** APK (нативная оболочка на Android) или Capacitor */
  function isNative() {
    if (window.AndroidPos) return true;
    return !!(window.Capacitor && window.Capacitor.isNativePlatform);
  }

  function isMobile() {
    if (isNative()) return true;
    if (location.protocol === 'file:') return true;   // APK всегда с file://
    var ua = (navigator && navigator.userAgent) || '';
    return /Android|iPhone|iPad|iPod|Windows Phone|IEMobile|Mobile Safari|Mobile\//i.test(ua);
  }

  function isIOS() {
    var ua = (navigator && navigator.userAgent) || '';
    if (/iPhone|iPad|iPod/i.test(ua)) return true;
    // iPadOS 13+ представляется как Macintosh
    return /Macintosh/.test(ua) && !!(navigator && navigator.maxTouchPoints > 1);
  }

  function manifestUrl() {
    var custom = config().updateUrl;
    if (isNative()) return custom ? String(custom) : '';
    // в браузере и PWA файл лежит рядом с приложением: свой домен, без CORS
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        var path = location.pathname || '/';
        var base = path.slice(0, path.lastIndexOf('/') + 1) || '/';
        return location.origin + base + 'version.json';
      }
    }
    return custom ? String(custom) : '';
  }

  function currentVersion() {
    return String(config().version || '0.0.0');
  }

  /* ---------- версии ---------- */

  function parts(version) {
    return String(version || '0')
      .replace(/^v/i, '')
      .split(/[.\-+]/)
      .map(function (chunk) { return parseInt(chunk, 10) || 0; });
  }

  /** true, если a новее b */
  function isNewer(a, b) {
    var pa = parts(a);
    var pb = parts(b);
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var x = pa[i] || 0;
      var y = pb[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  /* ---------- память (попытки и отсрочка) ---------- */

  function readStore() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' ? obj : {};
    } catch (e) { return {}; }
  }

  function writeStore(obj) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(obj || {})); } catch (e) { /* не критично */ }
  }

  function attemptsFor(version) {
    var store = readStore();
    var map = store.attempts || {};
    return map[version] || 0;
  }

  function bumpAttempt(version) {
    var store = readStore();
    var map = store.attempts || {};
    map[version] = (map[version] || 0) + 1;
    store.attempts = map;
    // храним только последние 6 версий, чтобы память не пухла
    var keys = Object.keys(map);
    if (keys.length > 6) {
      keys.sort(function (a, b) { return isNewer(a, b) ? -1 : 1; });
      keys.slice(6).forEach(function (k) { delete map[k]; });
    }
    writeStore(store);
    state.attempts = map[version];
    return state.attempts;
  }

  function snoozed() {
    var store = readStore();
    return store.snoozeUntil && store.snoozeUntil > Date.now();
  }

  /* ---------- сеть ---------- */

  function fetchManifest(url) {
    if (typeof fetch !== 'function') return Promise.reject(new Error('нет fetch'));
    var controller = null;
    var timer = null;
    var opts = { cache: 'no-store', credentials: 'omit' };
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(function () { try { controller.abort(); } catch (e) { /* ignore */ } }, MANIFEST_TIMEOUT);
    }
    return fetch(url, opts).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res || !res.ok) throw new Error('версия недоступна');
      return res.json();
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /* ---------- проверка ---------- */

  function check(force) {
    if (!isMobile()) return Promise.resolve(null);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(null);
    if (typeof currentUser === 'function' && !currentUser()) return Promise.resolve(null);
    var url = manifestUrl();
    if (!url) return Promise.resolve(null);

    var now = Date.now();
    if (!force && state.checkedAt && now - state.checkedAt < MIN_GAP_MS) return Promise.resolve(state.latest);
    if (!force && state.checking) return Promise.resolve(state.latest);

    state.checking = true;
    state.checkedAt = now;
    var sep = url.indexOf('?') === -1 ? '?' : '&';
    return fetchManifest(url + sep + 't=' + now).then(function (manifest) {
      state.checking = false;
      applyManifest(manifest);
      return manifest;
    }).catch(function () {
      // нет связи или сайт недоступен: молчим, работа продолжается
      state.checking = false;
      return null;
    });
  }

  function applyManifest(manifest) {
    if (!manifest || !manifest.version) return;
    var fresh = String(manifest.version);
    if (!isNewer(fresh, currentVersion())) {
      // версия та же или новее локальной — уведомление больше не нужно
      hideBanner();
      if (state.blocked) { state.blocked = false; removeOverlay(); }
      state.latest = null;
      return;
    }
    if (state.latest && state.latest.version === fresh && (state.banner || state.blocked)) return;
    if (snoozed()) return;
    state.latest = manifest;
    onAvailable(manifest);
  }

  function onAvailable(manifest) {
    state.attempts = attemptsFor(String(manifest.version));
    try { if (typeof saveDB === 'function') saveDB(); } catch (e) { /* ignore */ }
    var forced = manifest.forced !== false;
    var grace = parseInt(manifest.graceSec, 10);
    if (!isFinite(grace) || grace < 0) grace = GRACE_DEFAULT_SEC;
    if (!forced) grace = 0;
    showBanner(manifest, forced ? grace : -1);
    if (forced && grace === 0) { block(); return; }
    if (!forced) return;
    state.graceLeft = grace;
    startTimer();
  }

  function startTimer() {
    stopTimer();
    state.timer = setInterval(function () {
      state.graceLeft -= 1;
      if (state.graceLeft > 0) { updateBannerText(); return; }
      stopTimer();
      block();
    }, 1000);
  }

  function stopTimer() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  /* ---------- секунды в «2:41» ---------- */

  function mmss(sec) {
    var s = Math.max(0, parseInt(sec, 10) || 0);
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + (r < 10 ? '0' + r : String(r));
  }

  /* ---------- полоса предупреждения ---------- */

  function showBanner(manifest, graceLeft) {
    hideBanner();
    var el = document.createElement('div');
    el.className = 'update-banner';
    el.id = 'updateBanner';
    el.setAttribute('role', 'alert');
    document.body.appendChild(el);
    document.body.classList.add('has-update-banner');
    state.banner = el;
    state.graceLeft = graceLeft;
    updateBannerText();
    el.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-upd]') : null;
      if (!btn) return;
      if (btn.getAttribute('data-upd') === 'apply') apply();
    });
  }

  function updateBannerText() {
    if (!state.banner || !state.latest) return;
    var manifest = state.latest;
    var left = state.graceLeft;
    var tail = left > 0
      ? 'Работа продолжится только после обновления. Осталось <b>' + mmss(left) + '</b> — успейте закрыть текущий чек.'
      : 'Обновитесь, чтобы продолжить работу.';
    state.banner.innerHTML =
      '<div class="update-banner-in">' +
        '<div class="update-banner-ic">' + icon('download', 18) + '</div>' +
        '<div class="update-banner-txt">' +
          '<div class="update-banner-ttl">Доступно обновление ' + esc(String(manifest.version)) + '</div>' +
          '<div class="update-banner-sub">' + tail + '</div>' +
        '</div>' +
        '<button type="button" class="btn btn-primary btn-sm" data-upd="apply">Обновить</button>' +
      '</div>';
  }

  function hideBanner() {
    if (state.banner && state.banner.parentNode) state.banner.parentNode.removeChild(state.banner);
    state.banner = null;
    document.body.classList.remove('has-update-banner');
  }

  /* ---------- блокирующий экран ---------- */

  function blockText() {
    var manifest = state.latest || {};
    var current = currentVersion();
    var fresh = String(manifest.version || '');
    var what;
    if (isNative()) {
      what = 'Нажмите «Скачать обновление» — откроется браузер. Скачайте файл и нажмите «Установить» (Android спросит разрешение на установку из этого источника). После установки приложение откроется уже новой версией.';
    } else if (isIOS()) {
      what = 'Нажмите «Обновить сейчас». Если версия не сменилась — закройте приложение (свайп вверх) и откройте его снова с экрана «Домой».';
    } else {
      what = 'Нажмите «Обновить сейчас» — приложение скачает новую версию и перезагрузится само.';
    }
    return '<div class="update-block-card" role="dialog" aria-modal="true" aria-labelledby="updateBlockTitle">' +
        '<div class="update-block-ic">' + icon('download', 30) + '</div>' +
        '<h2 id="updateBlockTitle">Нужно обновить приложение</h2>' +
        '<p class="update-block-lead">Сейчас работает версия <b>' + esc(current) + '</b>. ' +
          'Вышла новая — <b>' + esc(fresh) + '</b>.</p>' +
        '<p class="update-block-txt">Чтобы чеки, склад и отчёты совпадали у всех, продолжайте работу после обновления. ' +
          'Данные этого устройства уже сохранены — при обновлении они не потеряются.</p>' +
        (manifest.notes ? '<div class="update-block-notes">' + esc(String(manifest.notes)) + '</div>' : '') +
        '<div class="update-block-what">' + whatsIcon() + '<span>' + esc(what) + '</span></div>' +
        '<div class="update-block-btns">' +
          '<button type="button" class="btn btn-primary btn-lg" data-upd="apply" id="updateNow">' +
            (isNative() && manifest.apk ? 'Скачать обновление' : 'Обновить сейчас') + '</button>' +
          (isNative() && manifest.apkDrive
            ? '<button type="button" class="btn btn-secondary btn-lg" data-upd="open-apk">Скачать с Google Диска</button>'
            : '') +
        '</div>' +
        (state.message ? '<div class="update-block-msg">' + esc(state.message) + '</div>' : '') +
        '<div class="update-block-foot">' +
          'Версия ' + esc(current) + ' · на сайте ' + esc(fresh) +
          (manifest.page ? ' · <a href="' + esc(String(manifest.page)) + '" target="_blank" rel="noopener">страница обновления</a>' : '') +
        '</div>' +
        (state.attempts >= ESCAPE_AFTER_FAILS
          ? '<button type="button" class="update-block-escape" data-upd="snooze">Не получается обновить — продолжить работу на 30 минут</button>'
          : '') +
      '</div>';
  }

  function whatsIcon() {
    return '<span class="update-block-what-ic">' + icon('info', 16) + '</span>';
  }

  function renderBlock() {
    if (!state.overlay) return;
    state.overlay.innerHTML = blockText();
  }

  function block() {
    if (state.blocked && state.overlay) return;
    if (!state.latest) return;
    state.blocked = true;
    stopTimer();
    hideBanner();
    removeOverlay();

    var el = document.createElement('div');
    el.className = 'update-block';
    el.id = 'updateBlock';
    el.innerHTML = blockText();
    document.body.appendChild(el);
    document.body.classList.add('no-scroll');
    state.overlay = el;

    el.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-upd]') : null;
      if (!btn) return;
      e.preventDefault();
      var act = btn.getAttribute('data-upd');
      if (act === 'apply') apply();
      else if (act === 'open-apk') openApk('drive');
      else if (act === 'snooze') snooze();
    });

    // всё, что под блокирующим экраном, не должно реагировать
    document.addEventListener('keydown', guardKeys, true);
    document.addEventListener('click', guardClicks, true);
    document.addEventListener('focusin', guardFocus, true);

    // фокус сразу на кнопке — чтобы работало с клавиатуры и не «проваливалось» в кассу
    var main = el.querySelector('#updateNow');
    if (main) { try { main.focus(); } catch (e) { /* ignore */ } }
  }

  function removeOverlay() {
    if (state.overlay && state.overlay.parentNode) state.overlay.parentNode.removeChild(state.overlay);
    state.overlay = null;
    document.body.classList.remove('no-scroll');
    document.removeEventListener('keydown', guardKeys, true);
    document.removeEventListener('click', guardClicks, true);
    document.removeEventListener('focusin', guardFocus, true);
  }

  function insideOverlay(node) {
    return !!(state.overlay && node && state.overlay.contains(node));
  }

  function guardKeys(e) {
    if (insideOverlay(e.target)) return;
    // Enter/пробел на кнопке внутри окна — обрабатывает сам браузер
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); }
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      var main = state.overlay && state.overlay.querySelector('#updateNow');
      if (main) main.click();
    }
  }

  function guardClicks(e) {
    if (insideOverlay(e.target)) return;
    e.stopPropagation();
    e.preventDefault();
  }

  function guardFocus(e) {
    if (insideOverlay(e.target)) return;
    var main = state.overlay && state.overlay.querySelector('#updateNow');
    if (main) { try { main.focus(); } catch (err) { /* ignore */ } }
  }

  /* ---------- применение ---------- */

  function openApk(which) {
    var manifest = state.latest || {};
    var url = which === 'drive'
      ? (manifest.apkDrive || '')
      : (manifest.apk || manifest.apkDrive || manifest.page || '');
    if (which === 'drive' && !url) return false;
    if (!url) {
      state.message = 'Ссылка на файл обновления не найдена. Сообщите администратору.';
      renderBlock();
      return false;
    }
    try {
      if (window.AndroidPos && typeof window.AndroidPos.openUrl === 'function') {
        // APK: отдаём ссылку нативной оболочке — она откроет браузер телефона
        window.AndroidPos.openUrl(url);
      } else if (window.Capacitor && window.Capacitor.isNativePlatform) {
        window.open(url, '_system');
      } else {
        window.open(url, '_blank');
      }
    } catch (e) {
      try { location.href = url; } catch (e2) { /* ignore */ }
    }
    state.message = 'Файл скачивается. Откройте его в загрузках и нажмите «Установить» — после этого приложение откроется уже новой версией.';
    renderBlock();
    return true;
  }

  function reloadApp() {
    if (state.reloading) return;
    state.reloading = true;
    try { location.reload(); } catch (e) { state.reloading = false; }
  }

  function apply() {
    var manifest = state.latest;
    if (!manifest) return false;
    var version = String(manifest.version);
    bumpAttempt(version);
    state.message = '';

    if (isNative()) {
      openApk();
      return true;
    }

    // сайт и PWA: обновляем service worker и перезагружаемся
    state.message = 'Обновляем…';
    renderBlock();
    updateBannerText();
    var finished = false;
    var done = function () {
      if (finished) return;
      finished = true;
      setTimeout(reloadApp, 700);
    };
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
        navigator.serviceWorker.getRegistration().then(function (reg) {
          if (!reg) return done();
          return reg.update().then(function () {
            if (reg.waiting) { try { reg.waiting.postMessage('skipWaiting'); } catch (e) { /* ignore */ } }
            done();
          }).catch(done);
        }).catch(done);
        setTimeout(done, 4000);   // страховка: не зависаем, если SW молчит
      } else {
        done();
      }
    } catch (e) {
      done();
    }
    return true;
  }

  function snooze() {
    var store = readStore();
    store.snoozeUntil = Date.now() + SNOOZE_MS;
    writeStore(store);
    state.blocked = false;
    state.message = '';
    removeOverlay();
    hideBanner();
    state.latest = null;
    if (typeof toast === 'function') toast('Напоминание об обновлении вернётся через 30 минут', 'info', 6000);
  }

  /* ---------- запуск ---------- */

  function start() {
    if (state.started) return;
    state.started = true;
    if (!isMobile()) return;
    setTimeout(function () { check(); }, 1500);
    setInterval(function () { check(); }, CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') check();
    });
    window.addEventListener('online', function () { check(true); });
  }

  window.POSUpdate = {
    start: start,
    check: check,
    apply: apply,
    snooze: snooze,
    state: function () {
      return {
        started: state.started,
        blocked: state.blocked,
        graceLeft: state.graceLeft,
        latest: state.latest ? state.latest.version : null,
        attempts: state.attempts,
        hasBanner: !!state.banner,
        hasOverlay: !!state.overlay,
        mobile: isMobile()
      };
    }
  };
})();
