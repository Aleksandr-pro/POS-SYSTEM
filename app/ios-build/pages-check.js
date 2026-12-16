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

  var state = { serverItems: null, revenueItems: null, revenueAt: 0, revenueBusy: false, busy: false, result: null, lastAt: 0 };

  var GROUPS = ['Данные', 'Сохранение', 'Отправка', 'Выручка', 'Сервер', 'Приложение'];
  var REVENUE_EVERY = 5 * 60 * 1000;   // сверка выручки — не чаще раза в 5 минут

  var GROUP_ICON = {
    'Данные': 'layers',
    'Сохранение': 'download',
    'Отправка': 'cloud',
    'Выручка': 'wallet',
    'Сервер': 'globe',
    'Приложение': 'shield'
  };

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
        '<button type="button" class="btn btn-secondary" id="ckReport">' + icon('receipt', 15) + ' Отчёт для поддержки</button>';

      root.innerHTML =
        '<div class="page">' +
          '<div class="page-head">' +
            '<div><h1>Проверка</h1><div class="sub">Данные · сохранение на устройстве · отправка · выручка за сегодня против сервера</div></div>' +
            '<div class="page-actions flex gap-8 wrap">' + actions + '</div>' +
          '</div>' +
          summaryCard(result.summary, result.at) +
          groupsHtml(result.items, (state.serverItems || []).concat(state.revenueItems || []).concat(state.eveningItems || [])) +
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
        state.revenueAt = 0;
        state.eveningAt = 0;
        rebuild();
        toast('Проверено заново', 'success');
      });

      root.querySelector('#ckReport').addEventListener('click', function () { reportModal(user); });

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
          if (res && res.error) toast(res.error, 'error', 5000);
          else toast('Данные обновлены', 'success');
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
