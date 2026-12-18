/* ============================================================
   POS Контроль — раздел «Проверка»
   ------------------------------------------------------------
   Один экран вместо переписки «у меня не работает».
   Показывает: целы ли данные, записались ли они на устройство,
   ушло ли всё на сервер и сходится ли с сервером по количеству.
   Плюс кнопки «Отправить сейчас», «Обновить данные» и отчёт,
   который можно переслать разработчику.
   ============================================================ */
(function () {
  'use strict';
  var PAGES = window.PAGES = window.PAGES || {};

  var state = { serverItems: null, revenueItems: null, revenueAt: 0, revenueBusy: false, busy: false, result: null, lastAt: 0, backupItems: null };

  var GROUPS = ['Данные', 'Сохранение', 'Отправка', 'Выручка', 'Вечернее окно', 'Ночная копия', 'Сервер', 'Приложение'];
  var REVENUE_EVERY = 5 * 60 * 1000;   // сверка выручки — не чаще раза в 5 минут

  var GROUP_ICON = {
    'Данные': 'layers',
    'Сохранение': 'download',
    'Отправка': 'cloud',
    'Выручка': 'wallet',
    'Вечернее окно': 'clock',
    'Ночная копия': 'download',
    'Сервер': 'globe',
    'Приложение': 'shield'
  };

  function money(n) {
    try { return fmtMoney(Math.round((Number(n) || 0) * 100) / 100); } catch (e) { return String(n); }
  }

  function levelBadge(level) {
    if (level === 'error') return '<span class="badge danger">' + icon('alert', 12) + ' Ошибка</span>';
    if (level === 'warn') return '<span class="badge warn">' + icon('info', 12) + ' Внимание</span>';
    return '<span class="badge success">' + icon('check', 12) + ' Норм</span>';
  }

  function summaryCard(summary, at) {
    var level = summary.level;
    var color = level === 'error' ? 'var(--danger-600)' : (level === 'warn' ? '#b54708' : 'var(--success-600)');
    var soft = level === 'error' ? 'var(--danger-soft)' : (level === 'warn' ? 'var(--warning-soft)' : 'var(--success-soft)');
    var iconName = level === 'error' ? 'alert' : (level === 'warn' ? 'info' : 'check');
    var title = level === 'error' ? 'Есть проблема — данные при этом на месте'
      : (level === 'warn' ? 'Всё работает, есть замечания'
        : 'Всё в порядке — данные на месте и отправлены');

    return '<div class="card" style="margin-bottom:16px">' +
      '<div class="card-body" style="display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap">' +
        '<div style="width:46px;height:46px;border-radius:14px;display:flex;align-items:center;justify-content:center;background:' + soft + ';color:' + color + ';flex:none">' +
          icon(iconName, 24) + '</div>' +
        '<div style="min-width:200px;flex:1">' +
          '<div style="font-weight:700;font-size:15.5px;color:' + color + '">' + title + '</div>' +
          '<div class="sub" style="margin-top:4px">Проверок: ' + summary.total +
            ' · в порядке: ' + summary.ok +
            ' · замечаний: ' + summary.warn +
            ' · ошибок: ' + summary.error +
            (at ? ' · проверено ' + fmtTime(at) : '') +
          '</div>' +
          '<div class="sub" style="margin-top:2px">Данные хранятся на устройстве и на сервере. Ни одна проверка ничего не удаляет и не исправляет — только показывает.</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function itemHtml(it) {
    var hint = it.hint ? '<div class="sub" style="margin-top:4px">→ ' + esc(it.hint) + '</div>' : '';
    return '<div class="ck-row" data-level="' + it.level + '" style="display:flex;gap:10px;padding:11px 0;border-top:1px solid var(--border)">' +
      '<div style="flex:none;min-width:92px">' + levelBadge(it.level) + '</div>' +
      '<div style="min-width:0;flex:1">' +
        '<div class="cell-main">' + esc(it.title) + '</div>' +
        (it.detail ? '<div class="sub">' + esc(it.detail) + '</div>' : '') +
        hint +
      '</div>' +
    '</div>';
  }

  function groupsHtml(items, extra) {
    var html = '';
    GROUPS.forEach(function (group) {
      var list = items.filter(function (it) { return it.group === group; });
      if (extra) list = list.concat(extra.filter(function (it) { return it.group === group; }));
      if (!list.length) return;
      var problems = list.filter(function (it) { return it.level !== 'ok'; }).length;
      html += '<div class="card" style="margin-bottom:14px">' +
        '<div class="card-head" style="padding-bottom:10px">' +
          '<div style="display:flex;gap:8px;align-items:center">' +
            '<span style="color:var(--muted)">' + icon(GROUP_ICON[group] || 'info', 16) + '</span>' +
            '<h3 style="margin:0">' + esc(group) + '</h3>' +
          '</div>' +
          '<div class="sub">' + (problems ? problems + ' ' + plural(problems, 'замечание', 'замечания', 'замечаний') : 'всё в порядке') + '</div>' +
        '</div>' +
        '<div class="card-body" style="padding-top:0">' + list.map(itemHtml).join('') + '</div>' +
      '</div>';
    });
    return html;
  }

  function reportModal(user) {
    var result = state.result || window.PosSelfCheck.run(user);
    var text = window.PosSelfCheck.reportText(result, user);
    var handle = openModal({
      title: 'Отчёт для поддержки',
      subtitle: 'Скопируйте и отправьте разработчику — по нему видно, что именно не так',
      size: 'lg',
      body: '<textarea class="input" id="ckReportText" rows="16" style="font-family:ui-monospace,monospace;font-size:12px;line-height:1.5" readonly></textarea>',
      footer: '<button type="button" class="btn btn-secondary" id="ckCopy">Скопировать</button>' +
        '<button type="button" class="btn btn-secondary" id="ckDownload">Скачать файлом</button>' +
        '<button type="button" class="btn btn-primary" data-close>Готово</button>',
      onMount: function (modal) {
        var area = modal.querySelector('#ckReportText');
        area.value = text;
        modal.querySelector('#ckCopy').addEventListener('click', function () {
          area.select();
          var done = false;
          try { done = document.execCommand('copy'); } catch (e) { done = false; }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { toast('Отчёт скопирован', 'success'); })
              .catch(function () { toast(done ? 'Отчёт скопирован' : 'Выделите текст и скопируйте вручную', done ? 'success' : 'warn'); });
          } else {
            toast(done ? 'Отчёт скопирован' : 'Выделите текст и скопируйте вручную', done ? 'success' : 'warn');
          }
        });
        modal.querySelector('#ckDownload').addEventListener('click', function () {
          try {
            var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'pos-kontrol-check-' + dayKey(Date.now()) + '.txt';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
            toast('Отчёт сохранён в загрузки', 'success');
          } catch (e) {
            toast('Скачивание недоступно — скопируйте текст', 'warn');
          }
        });
      }
    });
    return handle;
  }

  function sizeText(bytes) {
    var n = Number(bytes) || 0;
    return n >= 1024 * 1024 ? (n / (1024 * 1024)).toFixed(1) + ' МБ' : Math.max(1, Math.round(n / 1024)) + ' КБ';
  }

  /**
   * «Ночные копии»: точка возврата на каждый вечер.
   * Скачать можно всегда; восстановление — только с двойным подтверждением,
   * потому что оно заменяет текущие данные.
   */
  function backupsModal() {
    var mod = window.PosBackup;
    if (!mod) { toast('Модуль копий не загрузился', 'error'); return; }
    if (mod.supported && !mod.supported()) {
      toast('На этом устройстве ночные копии недоступны — скачайте копию в «Настройках»', 'warn', 7000);
      return;
    }
    var items = mod.list() || [];
    var body;
    if (!items.length) {
      body = '<div class="empty"><div class="empty-title">Ночных копий пока нет</div>' +
        '<div class="sub">Первая снимется сама в 03:10. Можно снять прямо сейчас — цифры берутся из этой базы.</div></div>';
    } else {
      body = '<div class="card" style="margin-bottom:12px"><div class="card-body" style="padding-top:12px">' +
        items.map(function (row) {
          return '<div class="ck-row" data-copy="' + esc(row.id) + '" style="display:flex;gap:10px;align-items:center;padding:10px 0;border-top:1px solid var(--border)">' +
            '<div style="flex:none;min-width:96px;font-weight:600">' + esc(row.id) + '</div>' +
            '<div style="min-width:0;flex:1">' +
              '<div class="cell-main">Чеков: ' + (Number(row.sales) || 0) + ' · точек: ' + (Number(row.points) || 0) + '</div>' +
              '<div class="sub">снята в ' + fmtTime(row.at) + (row.late ? ' (позже)' : '') + ' · ' + sizeText(row.bytes) + '</div>' +
            '</div>' +
            '<div style="flex:none;display:flex;gap:6px">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-download="' + esc(row.id) + '">Скачать</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-restore="' + esc(row.id) + '">Вернуть</button>' +
            '</div>' +
          '</div>';
        }).join('') +
        '</div></div>' +
        '<div class="form-note info" style="margin-top:4px">' + icon('info', 15) +
          '<span>Копия — это состояние базы на утро. «Вернуть» заменит текущие данные этой копией: сначала скачайте текущую копию, чтобы был путь назад.</span></div>';
    }

    openModal({
      title: 'Ночные копии',
      subtitle: 'Полная копия базы каждую ночь в 03:10. Хранятся последние ' + (mod.KEEP || 5) + ' ночей',
      size: 'lg',
      body: body,
      footer: '<button type="button" class="btn btn-secondary" id="ckBackupNow">' + icon('download', 15) + ' Сделать копию сейчас</button>' +
        '<button type="button" class="btn btn-primary" data-close>Готово</button>',
      onMount: function (modal) {
        var nowBtn = modal.querySelector('#ckBackupNow');
        if (nowBtn) nowBtn.addEventListener('click', function () {
          setButtonBusy(nowBtn, true, 'Сохраняем…');
          mod.saveNow().then(function (res) {
            setButtonBusy(nowBtn, false);
            if (!res || !res.ok) {
              toast('Копию сделать не удалось: ' + ((res && res.reason) || 'неизвестно'), 'error', 6000);
              return;
            }
            toast('Копия сохранена: ' + (res.meta.sales || 0) + ' чеков, ' + sizeText(res.meta.bytes), 'success');
            state.backupItems = null;
            modal.querySelector('[data-close]').click();
            if (typeof renderPageOnly === 'function') renderPageOnly();
          }).catch(function () {
            setButtonBusy(nowBtn, false);
            toast('Копию сделать не удалось', 'error');
          });
        });

        modal.querySelectorAll('[data-download]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-download');
            mod.download(id).then(function () {
              toast('Копия скачана', 'success');
            }).catch(function (e) {
              toast('Скачать не удалось: ' + ((e && e.message) || e), 'error', 6000);
            });
          });
        });

        modal.querySelectorAll('[data-restore]').forEach(function (btn) {
          btn.addEventListener('click', async function () {
            var id = btn.getAttribute('data-restore');
            var first = await confirmDialog({
              title: 'Вернуть данные за ' + id + '?',
              message: 'Текущие данные будут <b>заменены</b> ночной копией. Всё, что записано после неё, исчезнет с этого устройства.',
              confirmText: 'Продолжить',
              danger: true
            });
            if (!first) return;
            var second = await confirmDialog({
              title: 'Точно вернуть?',
              message: 'Сначала лучше скачать текущую копию кнопкой «Скачать» — иначе пути назад не будет. Вернуть данные за ' + id + '?',
              confirmText: 'Вернуть',
              danger: true
            });
            if (!second) return;
            try {
              await mod.restore(id);
              toast('Данные восстановлены. Приложение перезапустится', 'success', 5000);
              setTimeout(function () { location.reload(); }, 700);
            } catch (e) {
              toast('Восстановить не удалось: ' + ((e && e.message) || e), 'error', 7000);
            }
          });
        });
      }
    });
  }

  /**
   * «Копии дня»: что устройство запомнило в 17:30 / 21:00 / 23:30.
   * Это снимок цифр на момент времени — тот же расчёт, что в разделе продаж.
   */
  function copiesModal() {
    var mod = window.PosDayCopy;
    var days = [];
    var now = Date.now();
    for (var i = 0; i < 7; i++) {
      var ms = now - i * 86400000;
      var key = mod && mod.dateKeyOf ? mod.dateKeyOf(ms) : '';
      var list = mod && mod.list ? (mod.list(key) || []) : [];
      if (list.length) days.push({ key: key, items: list });
    }

    var body;
    if (!days.length) {
      body = '<div class="empty">' +
        '<div class="empty-title">Копий пока нет</div>' +
        '<div class="sub">Первая копия снимется сама в 17:30. Можно снять прямо сейчас — цифры берутся из продаж этого устройства.</div>' +
      '</div>';
    } else {
      body = days.map(function (day) {
        var rows = day.items.map(function (c) {
          return '<div class="ck-row" style="display:flex;gap:10px;padding:9px 0;border-top:1px solid var(--border)">' +
            '<div style="flex:none;min-width:64px;font-weight:600">' + esc(c.slot) + '</div>' +
            '<div style="min-width:0;flex:1">' +
              '<div class="cell-main">Чеков: ' + (Number(c.count) || 0) + ' · ' + money(Number(c.total) || 0) + '</div>' +
              '<div class="sub">' + (c.late ? 'снята позже, в ' + fmtTime(c.at) : 'снята в ' + fmtTime(c.at)) +
                (c.points && c.points.length ? ' · точек: ' + c.points.length : '') + '</div>' +
            '</div>' +
            '<div style="flex:none;text-align:right" class="sub">' + money(Number(c.cash) || 0) + ' нал.<br>' + money(Number(c.qr) || 0) + ' QR</div>' +
          '</div>';
        }).join('');
        var lastCopy = day.items[day.items.length - 1];
        var perPoint = (lastCopy && lastCopy.points && lastCopy.points.length)
          ? '<div class="sub" style="margin-top:6px">По точкам (последняя копия): ' +
              lastCopy.points.map(function (pt) {
                return esc(pt.name) + ' — ' + (Number(pt.count) || 0) + ' чек. на ' + money(Number(pt.total) || 0);
              }).join(' · ') + '</div>'
          : '';
        return '<div class="card" style="margin-bottom:12px">' +
          '<div class="card-head" style="padding-bottom:6px"><h3 style="margin:0">' + esc(day.key) + '</h3>' +
            '<div class="sub">' + day.items.length + ' ' + plural(day.items.length, 'копия', 'копии', 'копий') + '</div></div>' +
          '<div class="card-body" style="padding-top:0">' + rows + perPoint + '</div>' +
        '</div>';
      }).join('');
    }

    openModal({
      title: 'Копии дня',
      subtitle: 'Слепок цифр в 17:30, 21:00 и 23:30. Считается по тем же чекам, что в разделе «Продажи»',
      size: 'lg',
      body: body,
      footer: '<button type="button" class="btn btn-secondary" id="ckCopyNow">' + icon('camera', 15) + ' Снять копию сейчас</button>' +
        '<button type="button" class="btn btn-primary" data-close>Готово</button>',
      onMount: function (modal) {
        var btn = modal.querySelector('#ckCopyNow');
        if (!btn) return;
        btn.addEventListener('click', function () {
          try {
            var copy = mod.capture();
            toast('Копия снята: ' + copy.count + ' чеков на ' + money(copy.total), 'success');
            state.eveningAt = 0;
            state.eveningItems = null;
            modal.querySelector('[data-close]').click();
            if (typeof renderPageOnly === 'function') renderPageOnly();
          } catch (e) {
            toast('Копию снять не удалось: ' + ((e && e.message) || e), 'error', 6000);
          }
        });
      }
    });
  }

  PAGES.check = {
    render: function (root, ctx) {
      var user = ctx.user;
      var canManage = user.role === 'admin' || user.role === 'dev';
      var result = window.PosSelfCheck.run(user);
      state.result = result;
      state.lastAt = result.at;

      var api = window.POS_API;
      var st = api && api.syncStatus ? api.syncStatus() : { pending: 0, configured: false, online: true };
      var pending = Number(st.pending) || 0;

      var actions =
        '<button type="button" class="btn btn-secondary" id="ckAgain">' + icon('refresh', 15) + ' Проверить снова</button>' +
        (pending > 0 ? '<button type="button" class="btn btn-primary" id="ckPush">' + icon('upload', 15) + ' Отправить сейчас</button>' : '') +
        (canManage ? '<button type="button" class="btn btn-secondary" id="ckPull">' + icon('download', 15) + ' Обновить данные</button>' : '') +
        '<button type="button" class="btn btn-secondary" id="ckServer">' + icon('globe', 15) + ' Сверить с сервером</button>' +
        '<button type="button" class="btn btn-secondary" id="ckCopies">' + icon('clock', 15) + ' Копии дня</button>' +
        (canManage ? '<button type="button" class="btn btn-secondary" id="ckBackups">' + icon('download', 15) + ' Ночные копии</button>' : '') +
        '<button type="button" class="btn btn-secondary" id="ckReport">' + icon('receipt', 15) + ' Отчёт для поддержки</button>';

      root.innerHTML =
        '<div class="page">' +
          '<div class="page-head">' +
            '<div><h1>Проверка</h1><div class="sub">Данные · сохранение на устройстве · отправка · выручка за сегодня против сервера</div></div>' +
            '<div class="page-actions flex gap-8 wrap">' + actions + '</div>' +
          '</div>' +
          summaryCard(result.summary, result.at) +
          groupsHtml(result.items, (state.serverItems || []).concat(state.revenueItems || []).concat(state.eveningItems || []).concat(backupItems())) +
          '<div class="form-note info" style="margin-top:6px">' + icon('info', 15) +
            '<span>Здесь ничего не удаляется и не исправляется автоматически. Если проверка показывает ошибку — нажмите «Отчёт для поддержки» и отправьте текст разработчику: в нём версия, устройство, очередь отправки и последние сбои.</span>' +
          '</div>' +
        '</div>';

      // Выручку за сегодня сверяем сразу при открытии: это главный вопрос
      // «почему у меня не те цифры». Не чаще раза в 5 минут — чтобы не жечь
      // дневной лимит базы.
      if (window.PosSelfCheck && typeof window.PosSelfCheck.checkRevenue === 'function' &&
          !state.revenueBusy && Date.now() - state.revenueAt > REVENUE_EVERY) {
        state.revenueBusy = true;
        state.revenueAt = Date.now();
        window.PosSelfCheck.checkRevenue(user).then(function (items) {
          state.revenueBusy = false;
          state.revenueItems = items;
          if (document.body.contains(root) && activePageIsCheck()) ctx.rerender();
        }).catch(function () {
          state.revenueBusy = false;
        });
      }

      // «Ночная копия» считается мгновенно по локальным метаданным — без сети.
      if (!state.backupItems && window.PosSelfCheck && typeof window.PosSelfCheck.checkBackups === 'function') {
        state.backupItems = window.PosSelfCheck.checkBackups() || [];
      }

      // «Вечернее окно»: копия дня, расход лимита, очередь отправки.
      if (window.PosSelfCheck && typeof window.PosSelfCheck.checkEvening === 'function' &&
          !state.eveningBusy && Date.now() - (state.eveningAt || 0) > REVENUE_EVERY) {
        state.eveningBusy = true;
        state.eveningAt = Date.now();
        window.PosSelfCheck.checkEvening(user).then(function (items) {
          state.eveningBusy = false;
          state.eveningItems = items;
          if (document.body.contains(root) && activePageIsCheck()) ctx.rerender();
        }).catch(function () { state.eveningBusy = false; });
      }

      function backupItems() {
        return state.backupItems || [];
      }

      function activePageIsCheck() {
        return (location.hash || '').indexOf('check') !== -1;
      }

      function rebuild() {
        ctx.rerender();
      }

      root.querySelector('#ckAgain').addEventListener('click', function () {
        state.serverItems = null;
        state.revenueItems = null;
        state.eveningItems = null;
        state.backupItems = null;
        state.revenueAt = 0;
        state.eveningAt = 0;
        rebuild();
        toast('Проверено заново', 'success');
      });

      root.querySelector('#ckReport').addEventListener('click', function () { reportModal(user); });

      var copiesBtn = root.querySelector('#ckCopies');
      if (copiesBtn) copiesBtn.addEventListener('click', function () { copiesModal(); });

      var backupsBtn = root.querySelector('#ckBackups');
      if (backupsBtn) backupsBtn.addEventListener('click', function () { backupsModal(); });

      var pushBtn = root.querySelector('#ckPush');
      if (pushBtn) pushBtn.addEventListener('click', function () {
        if (!api || !api.syncNow) return;
        setButtonBusy(pushBtn, true, 'Отправляем…');
        api.syncNow({ silent: false, push: true, force: true, manual: true }).then(function (res) {
          setButtonBusy(pushBtn, false);
          if (res && res.error) toast(res.error, 'error', 5000);
          else if (res && res.pushed) toast('Отправлено: ' + res.pushed, 'success');
          rebuild();
        }).catch(function () { setButtonBusy(pushBtn, false); rebuild(); });
      });

      var pullBtn = root.querySelector('#ckPull');
      if (pullBtn) pullBtn.addEventListener('click', function () {
        if (!api || !api.syncNow) return;
        setButtonBusy(pullBtn, true, 'Обновляем…');
        api.syncNow({ silent: false, full: true, pull: true, force: true, manual: true }).then(function (res) {
          setButtonBusy(pullBtn, false);
          // Говорим по факту, сколько записей реально пришло: раньше кнопка
          // писала «Данные обновлены», даже когда не приносила ни одной записи.
          if (res && res.error) toast(res.error, 'error', 5000);
          else if (res && res.pulled) toast('Получено с сервера записей: ' + res.pulled, 'success', 5000);
          else if (res && res.hasMore) toast('На сервере есть ещё записи — нажмите ещё раз', 'warn', 5000);
          else toast('Новых записей на сервере нет — всё уже на устройстве', 'info', 5000);
          rebuild();
        }).catch(function () { setButtonBusy(pullBtn, false); rebuild(); });
      });

      var serverBtn = root.querySelector('#ckServer');
      if (serverBtn) serverBtn.addEventListener('click', function () {
        setButtonBusy(serverBtn, true, 'Сверяем…');
        state.revenueAt = Date.now();
        Promise.all([
          window.PosSelfCheck.checkServer(),
          window.PosSelfCheck.checkRevenue(user),
          window.PosSelfCheck.checkEvening(user)
        ]).then(function (results) {
          setButtonBusy(serverBtn, false);
          state.serverItems = results[0];
          state.revenueItems = results[1];
          state.eveningItems = results[2] || [];
          state.eveningAt = Date.now();
          rebuild();
          var all = results[0].concat(results[1]).concat(results[2] || []);
          var problems = all.filter(function (it) { return it.level !== 'ok'; }).length;
          toast(problems ? 'Есть расхождения — смотрите разделы «Выручка» и «Сервер»' : 'Записи и выручка совпадают с сервером',
            problems ? 'warn' : 'success', 6000);
        }).catch(function () {
          setButtonBusy(serverBtn, false);
          toast('Сверка не удалась', 'warn');
          rebuild();
        });
      });
    }
  };
})();
