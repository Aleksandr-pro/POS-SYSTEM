/* ============================================================
   POS Контроль — точка входа: роутер и каркас приложения
   ============================================================ */
(function () {
  'use strict';

  var NAV = {
    dashboard: { label: 'Панель', icon: 'grid' },
    cash: { label: 'Касса', icon: 'cash' },
    products: { label: 'Товары', icon: 'package' },
    stock: { label: 'Склад', icon: 'layers' },
    points: { label: 'Точки продаж', icon: 'pin' },
    time: { label: 'Время', icon: 'clock' },
    analytics: { label: 'Аналитика', icon: 'chart' },
    changes: { label: 'Изменения', icon: 'history' },
    check: { label: 'Проверка', icon: 'shield' },
    settings: { label: 'Настройки', icon: 'sliders' }
  };
  var WORK_ORDER = ['dashboard', 'cash', 'products', 'stock', 'points', 'time', 'analytics', 'changes'];
  var activePage = null;
  var activeUser = null;

  function defaultPage(user) {
    return canAccess(user, 'dashboard') ? 'dashboard' : 'cash';
  }

  function navigate(page) {
    var target = '#/' + page;
    if (location.hash === target) route();
    else location.hash = target;
  }

  function doLogout() {
    logoutUser();
    if (typeof window.resetCashState === 'function') window.resetCashState();
    activePage = null;
    toast('Вы вышли из аккаунта', 'info');
    if (location.hash === '#/login') route();
    else location.hash = '#/login';
  }

  function pageCtx(user, page) {
    return {
      user: user,
      page: page,
      navigate: navigate,
      rerender: function () { renderPageOnly(); },
      logout: doLogout
    };
  }

  /* ============================================================
     Прокрутка таблиц на телефоне
     ------------------------------------------------------------
     Раздел перерисовывается целиком (внутренний HTML заменяется), а вместе с
     ним обнуляется прокрутка каждой обёртки таблицы — и по горизонтали тоже.
     На телефоне это выглядит так: человек ведёт пальцем таблицу, а она
     «слетает» в исходное положение. Поэтому:
       • перед перерисовкой запоминаем положение всех прокручиваемых блоков,
         после — возвращаем его (в следующем кадре, иначе iOS сбрасывает);
       • пока палец на экране или идёт инерционная прокрутка, перерисовку
         откладываем до паузы.
     ============================================================ */

  var SCROLL_BLOCKS = '.table-wrap, [data-keep-scroll], .cart-items';
  var SCROLL_QUIET_MS = 900;   // столько тишины после прокрутки ждём перед перерисовкой
  var TOUCH_QUIET_MS = 500;    // палец на экране — не трогаем страницу
  var lastScrollAt = 0;
  var lastTouchAt = 0;

  function scrollBlocks() {
    var pageRoot = document.getElementById('pageRoot');
    if (!pageRoot || !pageRoot.querySelectorAll) return [];
    return Array.prototype.slice.call(pageRoot.querySelectorAll(SCROLL_BLOCKS));
  }

  function captureScroll() {
    return scrollBlocks().map(function (el) {
      return { top: el.scrollTop || 0, left: el.scrollLeft || 0 };
    });
  }

  function applyScroll(saved) {
    if (!saved || !saved.length) return;
    var blocks = scrollBlocks();
    for (var i = 0; i < saved.length && i < blocks.length; i++) {
      var el = blocks[i];
      var pos = saved[i];
      if (pos.top) el.scrollTop = pos.top;
      if (pos.left) el.scrollLeft = pos.left;
    }
  }

  function scrollIsBusy() {
    var now = Date.now();
    return (now - lastScrollAt) < SCROLL_QUIET_MS || (now - lastTouchAt) < TOUCH_QUIET_MS;
  }

  function bindScrollActivity() {
    if (window.__posScrollBound) return;
    window.__posScrollBound = true;
    // scroll не всплывает — слушаем на фазе перехвата, тогда видно и прокрутку
    // самой страницы, и прокрутку каждой таблицы (включая инерцию после пальца)
    document.addEventListener('scroll', function () { lastScrollAt = Date.now(); }, { passive: true, capture: true });
    ['touchstart', 'touchmove'].forEach(function (name) {
      document.addEventListener(name, function () { lastTouchAt = Date.now(); }, { passive: true, capture: true });
    });
  }

  /**
   * Касса и склад показывают остатки из своей базы. Если база давно не
   * обновлялась, продавец видит «нет в наличии» при живом товаре на точке.
   * При открытии этих разделов забираем свежие остатки (не чаще раза в минуту).
   */
  var stockFreshAt = 0;
  var salesFreshAt = 0;
  /**
   * Отчёты (панель, аналитика, изменения) не должны показывать вчерашнюю
   * картину: при открытии подтягиваем новые продажи с сервера, если прошло
   * больше 3 минут. Запрос инкрементальный — читаются только новые строки.
   */
  /**
   * Фоновое обновление данных закончилось. Раздел с таблицами перерисовываем
   * бережно (с сохранением прокрутки), остальные — как раньше. Открытое
   * модальное окно не рвём: данные появятся, когда его закроют.
   */
  function refreshAfterBackgroundSync() {
    if (document.querySelector('.modal-overlay')) return;
    if (canSafeRerender()) { scheduleSafeRerender(); return; }
    try { window.dispatchEvent(new Event('hashchange')); } catch (e) { /* ignore */ }
  }

  function refreshSalesOnOpen(page) {
    if (page !== 'dashboard' && page !== 'analytics' && page !== 'changes') return;
    var api = window.POS_API;
    if (!api || typeof api.syncNow !== 'function' || typeof api.isServerConfigured !== 'function') return;
    if (!api.isServerConfigured()) return;
    if (Date.now() - salesFreshAt < 180000) return;
    salesFreshAt = Date.now();
    setTimeout(function () {
      api.syncNow({ silent: true, only: ['sales', 'saleChanges', 'expenses', 'time'], pull: true })
        .then(refreshAfterBackgroundSync)
        .catch(function () {});
    }, 300);
  }

  function refreshStockOnOpen(page) {
    if (page !== 'cash' && page !== 'stock') return;
    var api = window.POS_API;
    if (!api || typeof api.syncNow !== 'function' || typeof api.isServerConfigured !== 'function') return;
    if (!api.isServerConfigured()) return;
    if (Date.now() - stockFreshAt < 300000) return;
    stockFreshAt = Date.now();
    var emptyBase = !DB || !DB.points || !DB.points.length || !DB.products || !DB.products.length;
    setTimeout(function () {
      var options = emptyBase
        ? { silent: true, full: true, pull: true, force: true }
        : { silent: true, only: ['stock', 'products'], pull: true, force: true };
      api.syncNow(options)
        .then(refreshAfterBackgroundSync)
        .catch(function () {});
    }, 300);
  }

  function navItemHtml(page, user) {
    var item = NAV[page];
    var label = (page === 'settings' && user.role === 'seller') ? 'Профиль' : item.label;
    var active = activePage === page;
    var tail = '';
    if (page === 'time' && user.role === 'seller' && !timeEntryFor(user.id)) {
      tail = '<span class="tail" title="Приход не отмечен">!</span>';
    }
    if (page === 'changes') {
      var unread = (typeof unreadChangesCount === 'function') ? unreadChangesCount(user) : 0;
      if (unread) tail = '<span class="tail" title="Новых изменений: ' + unread + '">' + (unread > 99 ? '99+' : unread) + '</span>';
    }
    return '<button type="button" class="side-item' + (active ? ' active' : '') + '" data-nav="' + page + '" title="' + label + '">' +
      icon(item.icon, 18) + '<span>' + label + '</span>' + tail + '</button>';
  }

  function shellHtml(user, page) {
    var workItems = WORK_ORDER.filter(function (p) { return canAccess(user, p); }).map(function (p) { return navItemHtml(p, user); }).join('');
    var systemItems = ['check', 'settings'].filter(function (p) { return canAccess(user, p); }).map(function (p) { return navItemHtml(p, user); }).join('');

    var shortNav = WORK_ORDER.concat(['check', 'settings']).filter(function (p) { return canAccess(user, p); }).slice(0, 4);
    var bottomItems = shortNav.map(function (p) {
      var label = (p === 'settings' && user.role === 'seller') ? 'Профиль' : NAV[p].label;
      return '<button type="button" class="bn-item' + (activePage === p ? ' active' : '') + '" data-nav="' + p + '">' +
        icon(NAV[p].icon, 22) + '<span>' + label + '</span></button>';
    }).join('');

    var now = new Date();
    return '<div class="app">' +
      '<aside class="sidebar" id="sidebar">' +
        '<div class="sidebar-brand">' +
          '<div class="logo-mark">' + icon('logo', 22) + '</div>' +
          '<div><div class="nm">POS Контроль</div><div class="tg">v' + APP_CONFIG.version + ' · офлайн-режим</div></div>' +
          '<button type="button" class="sidebar-collapse" id="sideCollapse" title="Свернуть меню (Ctrl+B)">' + icon('chevronLeft', 16) + '</button>' +
        '</div>' +
        '<nav class="side-nav">' +
          '<div class="side-label">Работа</div>' + workItems +
          '<div class="side-label">Система</div>' + systemItems +
        '</nav>' +
        '<div class="side-foot">' +
          '<div class="side-user">' +
            avatarHtml(user.fullName, 'avatar-sm') +
            '<div style="min-width:0"><div class="nm truncate">' + esc(user.fullName) + '</div><div class="rl">' + roleLabel(user.role) + '</div></div>' +
            '<button type="button" class="icon-btn danger logout" id="sideLogout" title="Выйти">' + icon('logout', 16) + '</button>' +
          '</div>' +
        '</div>' +
      '</aside>' +
      '<div class="nav-overlay" id="navOverlay"></div>' +
      '<div class="main">' +
        '<header class="topbar">' +
          '<div class="topbar-left">' +
            '<button type="button" class="icon-btn menu-btn" id="menuBtn" aria-label="Меню">' + icon('menu', 20) + '</button>' +
            '<div><div class="topbar-title">' + NAV[page].label + '</div>' +
              '<div class="topbar-crumb">POS Контроль · ' + roleLabel(user.role) + '</div></div>' +
          '</div>' +
          '<div class="topbar-right">' +
            (isIOS() && !isStandalone()
              ? '<button type="button" class="ios-get" id="iosGetBtn" title="Установить на iPhone">' + icon('download', 15) + ' Установить</button>'
              : '') +
            '<button type="button" class="topbar-search" id="globalSearch" title="Поиск по системе (Ctrl+K)">' +
              icon('search', 16) + '<span>Поиск по системе</span><span class="kbd-hint">Ctrl K</span>' +
            '</button>' +
            topbarPointHtml(user) +
            cloudPillHtml() +
            '<button type="button" class="theme-toggle" id="themeToggle" title="Переключить тему" aria-label="Переключить тему">' +
              icon(resolvedTheme() === 'dark' ? 'sun' : 'moon', 17) +
            '</button>' +
            '<span class="topbar-date">' + icon('calendar', 14) + ' ' + fmtDateShort(now) + ', ' + WEEKDAYS_SHORT[now.getDay()] + '</span>' +
            '<button type="button" class="topbar-user" id="topbarUser" title="Настройки профиля">' +
              avatarHtml(user.fullName, 'avatar-sm') +
              '<div style="text-align:left"><div class="nm">' + esc((user.fullName || '').split(' ')[0]) + '</div><div class="rl">' + roleLabel(user.role) + '</div></div>' +
            '</button>' +
          '</div>' +
        '</header>' +
        ((isIOS() && !isStandalone())
          ? '<div class="ios-browser-bar" id="iosBar">' + icon('info', 15) +
              '<span>Вы в <b>Safari</b>. Чтобы приложение открывалось как обычное — <b>«Поделиться» → «На экран „Домой“»</b>.</span>' +
              '<button type="button" class="x" id="iosBarX" aria-label="Скрыть">' + icon('x', 14) + '</button></div>'
          : '') +
        '<div id="pageRoot"></div>' +
      '</div>' +
      '<nav class="bottomnav">' + bottomItems +
        '<button type="button" class="bn-item" id="moreBtn">' + icon('menu', 22) + '<span>Ещё</span></button>' +
      '</nav>' +
    '</div>';
  }

  function topbarPointHtml(user) {
    if (!user || user.role !== 'seller') return '';
    var points = userPoints(user);
    if (points.length < 2) return '';
    var active = activePointId(user);
    return '<select class="select point-switch" id="topbarPoint" title="Точка продаж">' +
      points.map(function (p) {
        return '<option value="' + p.id + '"' + (p.id === active ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }).join('') +
      '</select>';
  }

  function cloudPillHtml() {
    var api = window.POS_API;
    if (!api || !api.isServerConfigured()) return '';
    var st = api.syncStatus();
    var pending = st.pending || 0;
    var cls = pending ? 'pending' : (st.error ? 'error' : 'ok');
    var title = pending
      ? 'Не отправлено: ' + pending + ' — нажмите, чтобы синхронизировать'
      : (st.error ? st.error : 'Данные синхронизированы');
    return '<button type="button" class="sync-pill ' + cls + '" id="syncPill" title="' + esc(title) + '">' +
      icon(pending ? 'sync' : 'cloud', 16) +
      (pending ? '<span class="cnt">' + pending + '</span>' : '') +
      '</button>';
  }

  function refreshCloudPill() {
    var pill = document.getElementById('syncPill');
    if (!pill) return;
    var api = window.POS_API;
    if (!api || !api.isServerConfigured()) { pill.remove(); return; }
    var holder = document.createElement('div');
    holder.innerHTML = cloudPillHtml();
    var fresh = holder.firstChild;
    if (fresh) pill.replaceWith(fresh);
    bindCloudPill();

    var pointSwitch = document.getElementById('topbarPoint');
    if (pointSwitch) {
      pointSwitch.addEventListener('change', function () {
        if (!setActivePoint(user, pointSwitch.value)) return;
        toast('Точка продаж: ' + pointName(pointSwitch.value), 'info', 2600);
        if (activePage === 'cash' && typeof window.resetCashStatePoint === 'function') window.resetCashStatePoint();
        renderApp(activePage, user);
      });
    }
  }

  function bindCloudPill() {
    var pill = document.getElementById('syncPill');
    if (!pill) return;
    pill.addEventListener('click', function () {
      var api = window.POS_API;
      if (!api) return;
      var st = api.syncStatus();
      if (st.pending && st.online) {
        pill.classList.add('busy');
        api.syncNow({ silent: false }).then(function () {
          pill.classList.remove('busy');
          refreshCloudPill();
          renderPageOnly();
        });
      } else {
        navigate('settings');
      }
    });
  }

  /* ---------- компьютерный режим: свёрнутый сайдбар, поиск, горячие клавиши ---------- */

  function desktopMode() {
    return window.matchMedia('(min-width: 1021px)').matches;
  }

  function applySidebarState(collapsed) {
    document.body.classList.toggle('side-collapsed', !!collapsed && desktopMode());
    try { localStorage.setItem('poskontrol_sidebar', collapsed ? 'collapsed' : 'open'); } catch (e) {}
  }

  function restoreSidebarState() {
    var saved = 'open';
    try { saved = localStorage.getItem('poskontrol_sidebar') || 'open'; } catch (e) {}
    applySidebarState(saved === 'collapsed');
  }

  function toggleSidebarCollapse() {
    if (!desktopMode()) return;
    applySidebarState(!document.body.classList.contains('side-collapsed'));
  }

  /** На компьютере кнопка «Экспорт» переезжает в шапку страницы */
  function syncExportButton() {
    var root = document.getElementById('pageRoot');
    if (!root) return;
    var fab = root.querySelector('.fab, .fab-inline');
    if (!fab) return;
    if (desktopMode()) {
      var head = root.querySelector('.page-head');
      var host = head;
      if (!host) {
        var greet = root.querySelector('.greet');
        if (greet) host = greet;
      }
      if (!host) return;
      fab.classList.add('fab-inline');
      var actions = host.querySelector('.page-actions');
      if (!actions) {
        actions = document.createElement('div');
        actions.className = 'page-actions';
        if (host.classList.contains('greet')) {
          var row = host.querySelector('.period-row');
          if (row) row.appendChild(actions); else host.appendChild(actions);
        } else {
          host.appendChild(actions);
        }
      }
      if (fab.parentNode !== actions) actions.appendChild(fab);
    } else if (fab.classList.contains('fab-inline')) {
      fab.classList.remove('fab-inline');
      if (!root.querySelector('.fab')) root.appendChild(fab);
    }
  }

  /** Поиск по всей системе (Ctrl+K) */
  function openCommandPalette() {
    if (document.querySelector('.cmdk-overlay') || !activeUser) return;
    var user = activeUser;

    var items = [];
    WORK_ORDER.concat(['settings']).forEach(function (page) {
      if (!canAccess(user, page)) return;
      var label = (page === 'settings' && user.role === 'seller') ? 'Профиль' : NAV[page].label;
      items.push({ group: 'Разделы', name: label, sub: 'Открыть раздел', icon: NAV[page].icon, run: function () { navigate(page); } });
    });

    if (user.role === 'seller') {
      items.push({ group: 'Разделы', name: 'Новая продажа', sub: 'Касса', icon: 'cash', run: function () { navigate('cash'); } });
    } else {
      items.push({ group: 'Действия', name: 'Ручная продажа за прошлую дату', sub: 'Касса', icon: 'edit', run: function () {
        navigate('cash');
        setTimeout(function () { if (typeof window.openManualSaleModal === 'function') window.openManualSaleModal({ user: activeUser, navigate: navigate, rerender: function () { renderPageOnly(); } }, {}); }, 220);
      } });
      items.push({ group: 'Действия', name: 'Добавить расход', sub: 'Панель → расходы', icon: 'wallet', run: function () {
        navigate('dashboard');
        setTimeout(function () { if (typeof window.openExpenseModal === 'function') window.openExpenseModal(); }, 220);
      } });
    }

    (DB.products || []).slice(0, 400).forEach(function (p) {
      items.push({ group: 'Товары', name: p.name, sub: fmtMoney(p.price) + (p.variant ? ' · вариант' : ''), icon: 'package', run: function () { navigate('products'); } });
    });
    (DB.points || []).forEach(function (p) {
      items.push({ group: 'Точки', name: p.name, sub: p.address || 'Точка продаж', icon: 'pin', run: function () { navigate(user.role === 'seller' ? 'cash' : 'points'); } });
    });
    if (user.role === 'admin' || user.role === 'dev') {
      (DB.users || []).forEach(function (u) {
        items.push({ group: 'Сотрудники', name: u.fullName, sub: '@' + u.username + ' · ' + roleLabel(u.role), icon: 'user', run: function () { navigate('points'); } });
      });
    }

    var overlay = document.createElement('div');
    overlay.className = 'cmdk-overlay';
    overlay.innerHTML =
      '<div class="cmdk" role="dialog" aria-modal="true" aria-label="Поиск">' +
        '<div class="cmdk-input-row">' + icon('search', 19) +
          '<input class="cmdk-input" id="cmdkInput" placeholder="Раздел, товар, точка, сотрудник…" autocomplete="off" spellcheck="false">' +
          '<span class="cmdk-esc">Esc</span>' +
        '</div>' +
        '<div class="cmdk-list" id="cmdkList"></div>' +
        '<div class="cmdk-foot">' +
          '<span><span class="k">↑</span><span class="k">↓</span> выбор</span>' +
          '<span><span class="k">Enter</span> открыть</span>' +
          '<span style="margin-left:auto"><span class="k">Ctrl</span><span class="k">K</span></span>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    var input = overlay.querySelector('#cmdkInput');
    var listEl = overlay.querySelector('#cmdkList');
    var visible = [], activeIndex = 0;

    function normalize(t) { return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim(); }

    function render() {
      var q = normalize(input.value);
      var matched = items.filter(function (it) {
        if (!q) return true;
        return normalize(it.name).indexOf(q) !== -1 || normalize(it.sub).indexOf(q) !== -1 || normalize(it.group).indexOf(q) !== -1;
      });
      var limit = q ? 40 : 22;
      visible = matched.slice(0, limit);
      if (activeIndex >= visible.length) activeIndex = Math.max(0, visible.length - 1);

      if (!visible.length) {
        listEl.innerHTML = '<div class="cmdk-empty">Ничего не найдено по запросу «' + esc(input.value) + '»</div>';
        return;
      }
      var html = '', group = '';
      visible.forEach(function (it, i) {
        if (it.group !== group) {
          group = it.group;
          html += '<div class="cmdk-group">' + esc(group) + '</div>';
        }
        html += '<button type="button" class="cmdk-item' + (i === activeIndex ? ' active' : '') + '" data-cmdk="' + i + '">' +
          '<span class="ic">' + icon(it.icon, 16) + '</span>' +
          '<span class="t"><span class="nm">' + esc(it.name) + '</span><span class="sub">' + esc(it.sub) + '</span></span>' +
          '<span class="hint">↵</span>' +
        '</button>';
      });
      listEl.innerHTML = html;
      var active = listEl.querySelector('.cmdk-item.active');
      if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
    }

    function runIndex(i) {
      var it = visible[i];
      if (!it) return;
      close();
      setTimeout(function () { it.run(); }, 30);
    }

    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    }

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIndex = Math.min(visible.length - 1, activeIndex + 1); render(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); activeIndex = Math.max(0, activeIndex - 1); render(); return; }
      if (e.key === 'Enter') { e.preventDefault(); runIndex(activeIndex); }
    }

    input.addEventListener('input', function () { activeIndex = 0; render(); });
    listEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cmdk]');
      if (btn) runIndex(Number(btn.getAttribute('data-cmdk')));
    });
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', onKey, true);

    render();
    setTimeout(function () { input.focus(); }, 40);
  }
  window.openCommandPalette = openCommandPalette;

  /* ---------- iPhone: подсказка «на экран Домой» ---------- */
  function isIOS() {
    var ua = navigator.userAgent || '';
    var iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return iOS && !window.MSStream;
  }

  function isStandalone() {
    return (window.navigator.standalone === true) ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  }

  function showIOSInstallHint() {
    if (!isIOS() || isStandalone()) return;
    try { if (localStorage.getItem('poskontrol_ios_hint') === 'off') return; } catch (e) {}
    if (document.querySelector('.ios-install')) return;

    var box = document.createElement('div');
    box.className = 'ios-install ios-only-hint';
    box.innerHTML =
      '<div class="ic">' + icon('download', 18) + '</div>' +
      '<div style="flex:1;min-width:0">' +
        '<div class="ttl">Установить на iPhone</div>' +
        '<div class="txt">В Safari нажмите <b>«Поделиться»</b> (квадрат со стрелкой вверх) → ' +
          '<b>«На экран „Домой“»</b>. Приложение откроется без адресной строки и будет работать без интернета.</div>' +
        '<button type="button" class="btn btn-secondary btn-sm go" id="iosHintGuide">Показать с картинками</button>' +
      '</div>' +
      '<button type="button" class="icon-btn cls" id="iosHintClose" aria-label="Закрыть">' + icon('x', 16) + '</button>';
    document.body.appendChild(box);

    box.querySelector('#iosHintGuide').addEventListener('click', function () {
      box.remove();
      openIOSGuide();
    });
    box.querySelector('#iosHintClose').addEventListener('click', function () {
      try { localStorage.setItem('poskontrol_ios_hint', 'off'); } catch (e) {}
      box.remove();
    });
    setTimeout(function () { if (box.parentNode) box.remove(); }, 22000);
  }

  /* ---------- обновления PWA ---------- */
  function watchServiceWorker() {
    if (!('serviceWorker' in navigator) || window.Capacitor) return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      // Новая версия встала — обновляем страницу сами, чтобы человек сразу
      // видел актуальные данные, а не жал «обновить».
      if (window.__swReloaded) return;
      window.__swReloaded = true;
      try { location.reload(); } catch (e) {}
    });
    function checkUpdate() {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (reg) reg.update().catch(function () {});
      }).catch(function () {});
    }
    setInterval(checkUpdate, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkUpdate();
    });
    checkUpdate();
  }

  /* ---------- iPhone: страница-инструкция и рамка в браузере ---------- */
  function isAndroid() { return /Android/i.test(navigator.userAgent || ''); }

  function openIOSGuide() {
    var android = isAndroid();
    var steps = [
      { n: '1', t: 'Откройте эту ссылку в Safari', d: 'Именно Safari. Из Chrome, Telegram или WhatsApp добавление не работает — откройте ссылку ещё раз через Safari.' },
      { n: '2', t: 'Нажмите кнопку «Поделиться»', d: 'Квадрат со стрелкой вверх — внизу по центру экрана. На iPad — вверху справа.' },
      { n: '3', t: 'Выберите «На экран „Домой“»', d: 'Пролистайте список вниз. Если пункта нет — прокрутите ещё, он почти в самом низу.' },
      { n: '4', t: 'Нажмите «Добавить»', d: 'На рабочем столе появится иконка POS Контроль. Открывайте приложение только через неё.' }
    ];
    var body =
      '<div class="form-note info" style="margin-bottom:14px">' + icon('info', 15) +
        '<span>После добавления на экран «Домой» приложение открывается на весь экран, без адресной строки, и работает без интернета.</span>' +
      '</div>' +
      '<div class="ios-steps">' + steps.map(function (st) {
        return '<div class="ios-step"><span class="num">' + st.n + '</span><div><div class="t">' + st.t + '</div><div class="d">' + st.d + '</div></div></div>';
      }).join('') + '</div>' +
      (android
        ? '<div class="form-note warn" style="margin-top:12px">' + icon('alert', 15) +
            '<span>Вы открыли с Android или компьютера. Инструкция для iPhone — на телефоне Apple. На Android ставится APK-файл, на компьютере — .exe.</span></div>'
        : '') +
      '<div class="ios-address" style="margin-top:14px"><div class="lbl">Адрес приложения — скопируйте и пришлите сотрудникам</div>' +
        '<div class="row"><input class="input" id="iosAddr" readonly value="' + esc(location.origin + location.pathname) + '">' +
        '<button type="button" class="btn btn-secondary" id="iosCopy">' + icon('download', 15) + ' Копировать</button></div></div>';

    openModal({
      title: 'Установить на iPhone',
      subtitle: 'Четыре шага — один раз',
      size: 'md',
      body: body,
      footer: '<button type="button" class="btn btn-primary" data-close>Понятно</button>',
      onMount: function (el) {
        var btn = el.querySelector('#iosCopy');
        var field = el.querySelector('#iosAddr');
        if (btn) btn.addEventListener('click', function () {
          field.select();
          var done = false;
          try { done = document.execCommand('copy'); } catch (e) {}
          if (navigator.clipboard && !done) {
            navigator.clipboard.writeText(field.value).then(function () { toast('Ссылка скопирована', 'success'); }).catch(function () { toast('Выделите и скопируйте адрес вручную', 'info'); });
          } else {
            toast(done ? 'Ссылка скопирована' : 'Выделите и скопируйте адрес вручную', done ? 'success' : 'info');
          }
        });
      }
    });
  }
  window.openIOSGuide = openIOSGuide;

  function bindDesktopChrome(user) {
    restoreSidebarState();

    var collapseBtn = document.getElementById('sideCollapse');
    if (collapseBtn) collapseBtn.addEventListener('click', toggleSidebarCollapse);

    var searchBtn = document.getElementById('globalSearch');
    if (searchBtn) searchBtn.addEventListener('click', openCommandPalette);

    var iosGet = document.getElementById('iosGetBtn');
    if (iosGet) iosGet.addEventListener('click', openIOSGuide);

    var iosBarX = document.getElementById('iosBarX');
    if (iosBarX) iosBarX.addEventListener('click', function () {
      var bar = document.getElementById('iosBar');
      if (bar) bar.remove();
    });

    if (!window.__deskKeysBound) {
      window.__deskKeysBound = true;
      document.addEventListener('keydown', function (e) {
        var mod = e.ctrlKey || e.metaKey;
        if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); openCommandPalette(); return; }
        if (mod && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); toggleSidebarCollapse(); return; }
        if (e.altKey && /^[1-9]$/.test(e.key)) {
          var pages = WORK_ORDER.concat(['settings']).filter(function (p) { return canAccess(activeUser, p); });
          var target = pages[Number(e.key) - 1];
          if (target) { e.preventDefault(); navigate(target); }
        }
      });
      var resizeTimer = null;
      window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
          applySidebarState(document.body.classList.contains('side-collapsed'));
          syncExportButton();
        }, 160);
      });
    }

    syncExportButton();
    showIOSInstallHint();
  }

  function bindShell(user) {
    var sidebar = document.getElementById('sidebar');
    var overlay = document.getElementById('navOverlay');
    var body = document.body;

    function openSidebar() {
      sidebar.classList.add('open');
      overlay.classList.add('show');
      body.classList.add('no-scroll');
    }
    function closeSidebar() {
      sidebar.classList.remove('open');
      overlay.classList.remove('show');
      if (!document.querySelector('.modal-overlay')) body.classList.remove('no-scroll');
    }

    var menuBtn = document.getElementById('menuBtn');
    if (menuBtn) menuBtn.addEventListener('click', function () {
      if (sidebar.classList.contains('open')) closeSidebar(); else openSidebar();
    });
    var moreBtn = document.getElementById('moreBtn');
    if (moreBtn) moreBtn.addEventListener('click', openSidebar);
    overlay.addEventListener('click', closeSidebar);

    document.querySelectorAll('[data-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        closeSidebar();
        navigate(btn.getAttribute('data-nav'));
      });
    });

    var logoutBtn = document.getElementById('sideLogout');
    if (logoutBtn) logoutBtn.addEventListener('click', function () {
      closeSidebar();
      confirmDialog({ title: 'Выйти из аккаунта?', message: 'Вы сможете войти снова по логину и паролю.', confirmText: 'Выйти' })
        .then(function (ok) { if (ok) doLogout(); });
    });

    var themeBtn = document.getElementById('themeToggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', function () {
        var theme = toggleTheme();
        themeBtn.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 17);
      });
    }

    bindCloudPill();

    var pointSwitch = document.getElementById('topbarPoint');
    if (pointSwitch) {
      pointSwitch.addEventListener('change', function () {
        if (!setActivePoint(user, pointSwitch.value)) return;
        toast('Точка продаж: ' + pointName(pointSwitch.value), 'info', 2600);
        if (activePage === 'cash' && typeof window.resetCashStatePoint === 'function') window.resetCashStatePoint();
        renderApp(activePage, user);
      });
    }

    bindDesktopChrome(user);

    var topbarUser = document.getElementById('topbarUser');
    if (topbarUser) topbarUser.addEventListener('click', function () { navigate('settings'); });
    var sideUser = document.getElementById('sideUser');
    if (sideUser) sideUser.addEventListener('click', function () { navigate('settings'); });
  }

  function renderPageOnly() {
    var pageRoot = document.getElementById('pageRoot');
    if (!pageRoot || !activeUser || !activePage) return;
    try {
      PAGES[activePage].render(pageRoot, pageCtx(activeUser, activePage));
      syncExportButton();
    } catch (err) {
      console.error('Ошибка раздела', err);
      var reason = (err && (err.message || err.name)) ? String(err.message || err.name) : String(err || 'неизвестная ошибка');
      var label = (NAV[activePage] && NAV[activePage].label) || activePage;
      // Причина сохраняется на устройстве: её видно в «Проверке», не нужно звонить админу.
      try { if (window.PosSafety && window.PosSafety.record) window.PosSafety.record('page', label + ': ' + reason); } catch (e) { /* ignore */ }
      pageRoot.innerHTML = '<div class="page"><div class="card">' +
        emptyState('alert', 'Раздел «' + label + '» не открылся',
          'Данные не потеряны. Причина записана в «Проверку» — там её видно. Попробуйте открыть раздел ещё раз.',
          '<button class="btn btn-primary" id="errRetry">Открыть ещё раз</button>' +
          '<button class="btn btn-secondary" id="errHome">На панель</button>' +
          '<button class="btn btn-secondary" id="errCheck">Проверка</button>') +
        '<div class="tiny muted" style="margin-top:10px;word-break:break-word">Причина: ' + esc(reason) + '</div>' +
        '</div></div>';
      var retry = pageRoot.querySelector('#errRetry');
      if (retry) retry.addEventListener('click', function () { renderPageOnly(); });
      var home = pageRoot.querySelector('#errHome');
      if (home) home.addEventListener('click', function () { navigate(defaultPage(activeUser)); });
      var toCheck = pageRoot.querySelector('#errCheck');
      if (toCheck) toCheck.addEventListener('click', function () { navigate('check'); });
    }
    // свежесть данных не зависит от того, как отрисовалась страница
    try { refreshStockOnOpen(activePage); refreshSalesOnOpen(activePage); } catch (e) { /* не критично */ }
  }

  /* Разделы, которые можно безопасно перерисовать «на ходу»: в них нет
     незаконченного ввода (формы и модальные окна не трогаем). */
  var SAFE_RERENDER = { dashboard: 1, analytics: 1, changes: 1, stock: 1 };
  var safeRerenderTimer = null;

  function canSafeRerender() {
    if (!activePage || !SAFE_RERENDER[activePage]) return false;
    if (!document.getElementById('pageRoot')) return false;
    if (document.querySelector('.modal-overlay')) return false;
    var focused = document.activeElement;
    if (focused && /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName)) return false;
    return true;
  }

  function safeRerenderNow() {
    if (!canSafeRerender()) return;
    var page = document.getElementById('pageRoot');
    var scroller = document.scrollingElement || document.documentElement;
    var savedBlocks = captureScroll();
    var pageTop = scroller ? scroller.scrollTop : 0;
    var innerTop = page ? (page.scrollTop || 0) : 0;
    renderPageOnly();
    // Прокрутку возвращаем в следующем кадре (и закрепляем во втором):
    // сразу после innerHTML телефоны сбрасывают её обратно.
    var restore = function () {
      if (scroller) scroller.scrollTop = pageTop;
      var fresh = document.getElementById('pageRoot');
      if (fresh) fresh.scrollTop = innerTop;
      applyScroll(savedBlocks);
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { restore(); requestAnimationFrame(restore); });
    } else {
      restore();
    }
  }

  /** Перерисовать раздел после синхронизации — но не под пальцем. */
  function scheduleSafeRerender() {
    if (!canSafeRerender()) return;
    clearTimeout(safeRerenderTimer);
    if (scrollIsBusy()) {
      safeRerenderTimer = setTimeout(scheduleSafeRerender, 400);
      return;
    }
    safeRerenderNow();
  }

  function renderApp(page, user) {
    watchServiceWorker();
    // Проверка обновления: телефон со старой версией получает уведомление,
    // а после трёх минут — блокировку до установки новой версии.
    try { if (window.POSUpdate && window.POSUpdate.start) window.POSUpdate.start(); } catch (e) { /* не мешаем работе */ }
    activeUser = user;
    activePage = page;
    document.getElementById('app').innerHTML = shellHtml(user, page);
    bindShell(user);
    document.title = 'POS Контроль — ' + NAV[page].label;
    renderPageOnly();
  }

  function renderAuth(page) {
    activePage = null;
    activeUser = null;
    var appEl = document.getElementById('app');
    appEl.innerHTML = '';
    document.title = page === 'register' ? 'POS Контроль — Регистрация' : 'POS Контроль — Вход';
    var ctx = { navigate: navigate, rerender: function () { renderAuth(page); } };
    if (PAGES[page]) PAGES[page].render(appEl, ctx);
  }

  function route() {
    var raw = (location.hash || '').replace(/^#\/?/, '').split('?')[0];
    var user = currentUser();

    if (!user) {
      var authPage = raw === 'register' ? 'register' : 'login';
      if (location.hash !== '#/' + authPage) history.replaceState(null, '', '#/' + authPage);
      renderAuth(authPage);
      return;
    }

    if (!raw || raw === 'login' || raw === 'register') {
      var target = defaultPage(user);
      history.replaceState(null, '', '#/' + target);
      raw = target;
    }
    if (!PAGES[raw] || !canAccess(user, raw)) {
      var fallback = defaultPage(user);
      toast('Доступ к разделу «' + (NAV[raw] ? NAV[raw].label : raw) + '» ограничен для вашей роли', 'warn');
      history.replaceState(null, '', '#/' + fallback);
      raw = fallback;
    }

    if (activePage && PAGES[activePage] && typeof PAGES[activePage].cleanup === 'function') {
      try { PAGES[activePage].cleanup(); } catch (e) { /* ignore */ }
    }
    renderApp(raw, user);
    try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
  }

  window.addEventListener('hashchange', route);

  window.addEventListener('error', function (e) {
    if (e && e.message) console.error('[POS]', e.message);
  });
  window.addEventListener('unhandledrejection', function (e) {
    console.error('[POS] Необработанная ошибка', e.reason);
  });

  function boot() {
    initCore();
    // Резервная копия базы в IndexedDB: если хранилище браузера очистили,
    // оно переполнилось или файл базы испорчен — берём данные из копии,
    // а не начинаем с пустой таблицы.
    var afterStorage = function (info) {
      if (info && info.source === 'mirror') {
        initCore();     // миграции и проверки уже на восстановленных данных
        toast('Данные восстановлены из резервной копии на устройстве', 'info', 7000);
      }
      startApp();
    };
    if (typeof restoreDBFromMirror === 'function') {
      restoreDBFromMirror().then(afterStorage).catch(function () { afterStorage(null); });
    } else {
      afterStorage(null);
    }
  }

  function startApp() {
    applyTheme();
    bindScrollActivity();
    // фотографии живут в IndexedDB: возвращаем их в память до отрисовки,
    // чтобы картинки были на месте с первого кадра
    // у продавца база приходит только по его точкам, поэтому чинить привязку
    // товаров может лишь админ/разработчик — иначе срежем чужие точки
    try {
      var bootUser = typeof currentUser === 'function' ? currentUser() : null;
      if (bootUser && (bootUser.role === 'admin' || bootUser.role === 'dev') && typeof repairPointLinks === 'function') {
        var repair = repairPointLinks();
        if (repair.fixed) console.info('Привязка товаров к точкам поправлена:', repair);
      }
    } catch (e) { /* не мешаем запуску */ }

    try {
      if (typeof hydratePhotos === 'function') {
        hydratePhotos().catch(function () { /* без фото приложение работать должно */ });
      }
    } catch (e) { /* ignore */ }
    if (window.POS_API) {
      window.POS_API.startAutoSync();
      window.addEventListener('pos:sync', function (ev) {
        refreshCloudPill();
        // Пришли чужие записи — открытый список должен их показать сразу.
        // Раньше обновлялась только «Панель», а «Аналитика», «Изменения» и
        // «Склад» показывали вчерашнюю картину до переключения раздела.
        // Формы и модальные окна не трогаем: там человек печатает, а во время
        // прокрутки таблицы перерисовку откладываем (иначе список «слетает»).
        var detail = (ev && ev.detail) || {};
        // Синхронизация бывает и пустой (отправили своё, ничего не приехало).
        // Перерисовывать в этом случае нечего — а лишняя перерисовка как раз
        // и сбрасывала прокрутку таблиц под пальцем.
        if (!detail.replaced && !Number(detail.pulled)) return;
        scheduleSafeRerender();
      });
      window.addEventListener('pos:sync-error', function () { refreshCloudPill(); });

      // Сбой в приложении: не пугаем, но и не молчим — говорим, что данные целы,
      // и куда смотреть. Подробности уже записаны в «Проверку».
      var lastErrorToast = 0;
      window.addEventListener('pos:app-error', function () {
        if (Date.now() - lastErrorToast < 5 * 60000) return;
        lastErrorToast = Date.now();
        toast('Был сбой, но данные целы. Подробности — в разделе «Проверка»', 'warn', 8000);
      });

      // после каждой синхронизации админ заново проверяет привязку товаров к точкам:
      // если товар пришёл со ссылкой на удалённую точку, он иначе исчезнет у продавцов
      window.addEventListener('pos:sync', function () {
        try {
          var actor = typeof currentUser === 'function' ? currentUser() : null;
          if (!actor || (actor.role !== 'admin' && actor.role !== 'dev')) return;
          if (typeof repairPointLinks === 'function') repairPointLinks();
        } catch (e) { /* не мешаем синхронизации */ }
      });
      // Данные подтягиваются сами: при запуске, после входа и после обновления.
      setTimeout(function () {
        if (window.POS_API.ensureServerData) window.POS_API.ensureServerData({ silent: true });
        else window.POS_API.syncNow({ silent: true, full: true });
      }, 1200);

      // первая загрузка новой версии — полный снимок, чтобы устройство догнало остальные
      (function () {
        var KEY = 'poskontrol_seen_version';
        var seen = null;
        try { seen = localStorage.getItem(KEY); } catch (e) { seen = null; }
        if (seen !== APP_CONFIG.version) {
          try { localStorage.setItem(KEY, APP_CONFIG.version); } catch (e) { /* ignore */ }
          setTimeout(function () {
            if (window.POS_API.ensureServerData) window.POS_API.ensureServerData({ silent: true });
          }, 2500);
        }
      })();
    }
    if (!location.hash) {
      var user = currentUser();
      history.replaceState(null, '', user ? '#/' + defaultPage(user) : '#/login');
    }

    // забытые смены: закрываем при запуске и далее раз в 20 секунд
    autoCloseOpenShifts();
    startShiftWatcher();

    // «Копия дня»: слепки в 17:30, 21:00 и 23:30 — чтобы вечером было
    // с чем сверить. Пропущенный слот снимается при первом открытии.
    try {
      if (window.PosDayCopy && window.PosDayCopy.start) window.PosDayCopy.start();
    } catch (e) { /* слепок не должен мешать работе кассы */ }

    // «Ночная копия»: раз в сутки в 03:10 полная копия базы в IndexedDB.
    // Если приложение в это время закрыто — снимется при первом открытии.
    try {
      if (window.PosBackup && window.PosBackup.start) window.PosBackup.start();
    } catch (e) { /* копия не должна мешать работе кассы */ }

    route();
  }

  /**
   * Следит за границей 02:00:
   *  — закрывает смены, где забыли отметить уход;
   *  — завершает сессию продавца в 02:00.
   */
  function startShiftWatcher() {
    var lastTick = Date.now();
    setInterval(function () {
      var now = Date.now();
      var closed = autoCloseOpenShifts(now);
      var user = currentUser();

      if (closed.length && user) {
        var mine = closed.some(function (t) { return t.userId === user.id; });
        if (mine) toast('Смена закрыта автоматически в ' + fmtTime(shiftAutoCloseAt(closed[0].date)) + ': уход не был отмечен', 'info', 6000);
      }

      var boundary = nightBoundaryBetween(lastTick, now);
      lastTick = now;
      if (!boundary) return;

      // 02:00 — сессия продавца завершается
      if (user && user.role === 'seller') {
        logoutUser();
        if (typeof window.resetCashState === 'function') window.resetCashState();
        activePage = null;
        toast('Смена завершена автоматически в 02:00. Войдите снова перед началом работы', 'info', 7000);
        history.replaceState(null, '', '#/login');
        route();
      }
    }, 20000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
