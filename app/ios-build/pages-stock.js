/* ============================================================
   POS Контроль — склад: остатки по точкам, история изменений
   ============================================================ */
(function () {
  'use strict';
  var PAGES = window.PAGES = window.PAGES || {};
  var MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
  function salesYearOptions(current) {
    var y = new Date().getFullYear();
    var out = '';
    for (var i = 0; i <= 5; i++) {
      var v = String(y - i);
      out += '<option value="' + v + '"' + (String(current) === v ? ' selected' : '') + '>' + v + '</option>';
    }
    return out;
  }
  var pageState = { pointId: null, search: '', periodFrom: null, periodTo: null, salesPeriod: 'day', salesDay: null, salesMonth: null, salesYear: null, salesFrom: null, salesTo: null };

  /** Когда данные последний раз забирались с сервера — сверка считается по ним. */
  function freshnessLabel() {
    var api = window.POS_API;
    if (!api) return 'этом устройстве';
    var st = api.syncStatus();
    if (!st.configured || !st.lastPullAt) return 'этом устройстве';
    var time = fmtTime(st.lastPullAt);
    if (st.serverHasNew && (st.serverHasNew.catalog || st.serverHasNew.data)) {
      return time + ' (на сервере есть новее — нажмите «Обновить данные»)';
    }
    return time;
  }

  /** Период, выбранный в «Продажах на точке» — по нему считаем и склад. */
  function stockPeriod() {
    // Никакая дата из настроек не должна ронять таблицу склада:
    // при любой ошибке показываем «сегодня» — цифры всё равно будут верные.
    try {
      return computeStockPeriod();
    } catch (e) {
      try { if (window.PosSafety && window.PosSafety.record) window.PosSafety.record('block', 'склад · период: ' + (e && e.message)); } catch (e2) { /* ignore */ }
      var today = new Date();
      return { from: startOfDay(today), to: endOfDay(today), label: 'сегодня' };
    }
  }

  function computeStockPeriod() {
    var period = pageState.salesPeriod || 'day';
    var now = new Date();
    var todayKey = dayKey(now);
    if (!pageState.salesDay) pageState.salesDay = todayKey;
    if (!pageState.salesMonth) pageState.salesMonth = todayKey.slice(0, 7);
    if (!pageState.salesYear) pageState.salesYear = String(now.getFullYear());
    if (period === 'month') {
      var mp = pageState.salesMonth.split('-');
      return { from: new Date(Number(mp[0]), Number(mp[1]) - 1, 1).getTime(),
        to: endOfDay(new Date(Number(mp[0]), Number(mp[1]), 0)), label: MONTHS_RU[Number(mp[1]) - 1] + ' ' + mp[0] };
    }
    if (period === 'year') {
      var y = Number(pageState.salesYear);
      return { from: new Date(y, 0, 1).getTime(), to: endOfDay(new Date(y, 11, 31)), label: y + ' год' };
    }
    if (period === 'period') {
      var f = parseDayKey(pageState.salesFrom || dayKey(addDays(now, -29))) || now;
      var t = parseDayKey(pageState.salesTo || todayKey) || now;
      return { from: startOfDay(f), to: endOfDay(t), label: fmtDate(f) + ' — ' + fmtDate(t) };
    }
    var d = parseDayKey(pageState.salesDay) || now;
    return { from: startOfDay(d), to: endOfDay(d), label: pageState.salesDay === todayKey ? 'сегодня' : fmtDate(d) };
  }

  function stockData(pointId) {
    var list = productsForPoint(pointId).map(function (product) {
      var row = stockRow(pointId, product.id);
      return { product: product, row: row };
    });
    // Продажа могла уйти на точку, к которой товар не привязан в каталоге, —
    // тогда строка склада всё равно существует, и её обязательно показываем:
    // иначе «продали, а на складе не списалось» выглядит как потеря данных.
    var seen = {};
    list.forEach(function (x) { seen[x.product.id] = true; });
    (DB.stock || []).forEach(function (row) {
      if (!row || row.pointId !== pointId || !row.productId || seen[row.productId]) return;
      var product = getProduct(row.productId);
      if (!product) return;
      seen[row.productId] = true;
      list.push({ product: product, row: row });
    });
    return list.sort(function (a, b) { return String(a.product.name || '').localeCompare(String(b.product.name || ''), 'ru'); });
  }

  function stats(pointId) {
    var data = stockData(pointId);
    var tracked = data.filter(function (x) { return x.row; });
    return {
      positions: tracked.length,
      total: tracked.reduce(function (s, x) { return s + x.row.qty; }, 0),
      low: tracked.filter(function (x) { return x.row.qty > 0 && x.row.qty <= 5; }).length,
      out: tracked.filter(function (x) { return x.row.qty === 0; }).length,
      untracked: data.length - tracked.length,
      products: data.length
    };
  }

  function openHistoryModal(user, pointId, product) {
    var row = stockRow(pointId, product.id);
    var history = row && row.history ? row.history : [];
    openModal({
      title: 'История остатков',
      subtitle: product.name + ' · ' + pointName(pointId),
      size: 'sm',
      body: history.length
        ? '<div class="history-list">' + history.slice(0, 40).map(function (h) {
            var kind = stockMoveKind(h);
            return '<div class="history-row">' +
              '<div class="d ' + (h.delta >= 0 ? 'plus' : 'minus') + '">' + (h.delta > 0 ? '+' : '') + h.delta + '</div>' +
              '<div class="grow"><div class="flex between gap-8"><span class="semibold">' + esc(h.note || 'Изменение') + '</span>' +
                '<span class="stock-qty" style="font-size:12px">' + h.qtyAfter + ' шт</span></div>' +
                '<div class="tm">' + fmtDateTime(h.at) + ' · ' + '<span class="badge neutral tiny">' + esc(stockKindLabel(kind)) + '</span> · ' + esc(h.by || '') + '</div></div>' +
            '</div>';
          }).join('') + '</div>'
        : '<div class="muted small" style="padding:6px 0 10px">История пуста — остаток ещё не изменялся.</div>',
      footer: '<button type="button" class="btn btn-secondary" data-close>Закрыть</button>',
      onMount: function (el, close) { el.querySelector('[data-close]').addEventListener('click', close); }
    });
  }

  /**
   * Пересчёт (инвентаризация). Человек идёт по складу с телефоном и вписывает,
   * сколько товара на самом деле. Разница применяется одной пачкой, каждая
   * правка остаётся в истории как «Пересчёт склада».
   */
  function openRecountModal(args) {
    var user = args.user;
    var pointId = args.pointId;
    if (!pointId) { toast('Выберите точку продаж', 'warn'); return; }
    var data = stockData(pointId);
    if (!data.length) { toast('На этой точке нет товаров', 'warn'); return; }

    var rowsHtml = data.map(function (item) {
      var p = item.product, row = item.row;
      var program = row ? (Number(row.qty) || 0) : null;
      return '<tr data-recount-row data-pid="' + p.id + '">' +
        '<td><div class="cell-main">' + esc(p.name) + '</div><div class="cell-sub">' + esc(categoryName(p.categoryId)) + '</div></td>' +
        '<td class="text-right">' + (program === null ? '<span class="stock-qty-none">не учитывается</span>' : program + ' шт') + '</td>' +
        '<td class="text-right" style="width:120px"><input class="input" data-recount-input inputmode="numeric" ' +
          'value="' + (program === null ? '' : program) + '" placeholder="—" style="height:36px;text-align:right"></td>' +
        '<td class="text-right" data-recount-diff><span class="muted">—</span></td>' +
      '</tr>';
    }).join('');

    openModal({
      title: 'Пересчёт склада',
      subtitle: pointName(pointId) + ' · впишите фактическое количество',
      size: 'lg',
      body:
        '<div class="form-note info" style="margin-bottom:12px">' + icon('info', 15) +
          '<span>Впишите, сколько товара на самом деле. Программа сама посчитает разницу и запишет её в историю как «Пересчёт склада». Поля с «—» не трогаем — товар останется не учтённым.</span>' +
        '</div>' +
        '<div class="table-wrap" style="max-height:54vh">' +
          '<table class="tbl"><thead><tr>' +
            '<th>Товар</th><th class="text-right">По программе</th><th class="text-right">Фактически</th><th class="text-right">Разница</th>' +
          '</tr></thead><tbody>' + rowsHtml + '</tbody></table>' +
        '</div>' +
        '<div id="recountSummary" class="form-note" style="margin-top:12px"></div>',
      footer:
        '<button type="button" class="btn btn-secondary" data-cancel>Отмена</button>' +
        '<button type="button" class="btn btn-primary" id="recountApply">Применить пересчёт</button>',
      onMount: function (el, close) {
        var body = el;
        function rowsData() {
          return Array.prototype.slice.call(body.querySelectorAll('[data-recount-row]')).map(function (tr) {
            var input = tr.querySelector('[data-recount-input]');
            var productId = tr.getAttribute('data-pid');
            var row = stockRow(pointId, productId);
            return {
              productId: productId,
              value: input ? input.value.trim() : '',
              current: row ? (Number(row.qty) || 0) : null,
              diffCell: tr.querySelector('[data-recount-diff]')
            };
          });
        }
        function paint() {
          var list = rowsData();
          var plus = 0, minus = 0, positions = 0;
          list.forEach(function (item) {
            if (!item.diffCell) return;
            if (item.value === '') { item.diffCell.innerHTML = '<span class="muted">—</span>'; return; }
            var next = parseAmount(item.value);
            if (!isFinite(next)) { item.diffCell.innerHTML = '<span style="color:var(--danger)">?</span>'; return; }
            if (item.current === null) {
              item.diffCell.innerHTML = '<span style="color:var(--success, #16a34a)">на учёт: ' + next + '</span>';
              positions++;
              plus += next;
              return;
            }
            var delta = next - item.current;
            if (!delta) { item.diffCell.innerHTML = '<span class="muted">0</span>'; return; }
            positions++;
            if (delta > 0) plus += delta; else minus += -delta;
            item.diffCell.innerHTML = '<b style="color:' + (delta > 0 ? 'var(--success, #16a34a)' : 'var(--danger)') + '">' +
              (delta > 0 ? '+' : '−') + Math.abs(delta) + '</b>';
          });
          var summary = body.querySelector('#recountSummary');
          if (!summary) return;
          summary.className = 'form-note ' + (positions ? 'info' : '');
          summary.innerHTML = positions
            ? icon('check', 15) + '<span>Изменится позиций: <b>' + positions + '</b>' +
                (plus ? ' · прибавится <b>' + plus + ' шт</b>' : '') +
                (minus ? ' · спишется <b>' + minus + ' шт</b>' : '') + '</span>'
            : icon('info', 15) + '<span>Пока ничего не изменено: впишите фактическое количество там, где оно отличается.</span>';
        }
        body.querySelectorAll('[data-recount-input]').forEach(function (input) {
          input.addEventListener('input', paint);
        });
        paint();

        body.querySelector('[data-cancel]').addEventListener('click', close);
        body.querySelector('#recountApply').addEventListener('click', function () {
          var entries = rowsData().map(function (item) {
            return { productId: item.productId, qty: item.value };
          });
          var res = stockRecount(pointId, entries, user);
          if (res.skipped) toast('Часть строк пропущена: неверное количество', 'warn', 4200);
          if (!res.changed) { toast('Изменений нет — всё уже сходится', 'info'); close(); return; }
          close();
          toast('Пересчёт применён: выровнено ' + res.changed + ' ' + plural(res.changed, 'позиция', 'позиции', 'позиций') +
            (res.plus ? ', +' + res.plus + ' шт' : '') + (res.minus ? ', −' + res.minus + ' шт' : ''), 'success', 5200);
          if (args.onDone) args.onDone();
        });
      }
    });
  }

  function openStockModal(args) {
    var user = args.user;
    var pointId = args.pointId;
    var products = productsForPoint(pointId);
    if (!products.length) {
      toast('Сначала добавьте товары в каталог', 'warn');
      return;
    }
    var presetProduct = args.product || null;
    var currentRow = presetProduct ? stockRow(pointId, presetProduct.id) : null;
    var startQty = currentRow ? (Number(currentRow.qty) || 0) : null;

    var selectField = presetProduct
      ? '<div class="field"><label>Товар</label><div class="input" style="display:flex;align-items:center">' + esc(presetProduct.name) + '</div></div>'
      : '<div class="field"><label for="stockProduct">Товар</label><select class="select" id="stockProduct">' +
          products.map(function (p) {
            var row = stockRow(pointId, p.id);
            return '<option value="' + p.id + '">' + esc(p.name) + (row ? ' — сейчас ' + row.qty + ' шт' : ' — не учитывается') + '</option>';
          }).join('') +
        '</select></div>';

    openModal({
      title: startQty === null ? 'Взять товар на учёт' : 'Изменить остаток',
      subtitle: pointName(pointId) + (startQty === null ? ' · сейчас товар не учитывается' : ' · сейчас ' + startQty + ' шт'),
      size: 'sm',
      body: '<form id="stockForm" style="display:flex;flex-direction:column;gap:14px">' +
        selectField +
        '<div class="field"><label for="stockQty">Сколько штук на точке сейчас</label>' +
          '<input class="input" id="stockQty" inputmode="numeric" value="' + (startQty === null ? '' : startQty) + '" placeholder="0" autofocus>' +
          '<div class="flex gap-8 wrap" style="margin-top:8px">' +
            [1, 5, 10].map(function (n) {
              return '<button type="button" class="btn btn-sm btn-secondary" data-add="' + n + '">+' + n + '</button>';
            }).join('') +
            '<button type="button" class="btn btn-sm btn-secondary" data-add="0">0</button>' +
          '</div>' +
        '</div>' +
        '<div class="form-note" id="stockDiffNote"></div>' +
        '<div class="field"><label for="stockNote">Комментарий</label>' +
          '<input class="input" id="stockNote" placeholder="Например: поставка, пересчёт, списание"></div>' +
        '<div class="form-note info">' + icon('info', 15) +
          '<span>Здесь вы вписываете фактическое количество — разница запишется в историю как <b>корректировка</b>, а не как поставка. Приход товара оформляйте кнопкой «Поставка». «0 шт» значит «нет в наличии» — в кассе такой товар не продаётся; пока товар не учтён, он продаётся без ограничения.</span></div>' +
      '</form>',
      footer:
        (currentRow ? '<button type="button" class="btn btn-danger-soft" id="stockRemove">' + icon('trash', 15) + ' Убрать из учёта</button>' : '') +
        '<button type="button" class="btn btn-secondary" id="stockCancel">Отмена</button>' +
        '<button type="button" class="btn btn-primary" id="stockSave">Сохранить</button>',
      onMount: function (el, close) {
        var qtyInput = el.querySelector('#stockQty');
        var noteInput = el.querySelector('#stockNote');
        var productSel = el.querySelector('#stockProduct');
        var diffNote = el.querySelector('#stockDiffNote');

        function pickedProductId() {
          return presetProduct ? presetProduct.id : (productSel ? productSel.value : '');
        }
        function pickedQty() {
          var row = stockRow(pointId, pickedProductId());
          return row ? (Number(row.qty) || 0) : null;
        }
        function paintDiff() {
          if (!diffNote) return;
          var was = pickedQty();
          var raw = qtyInput.value.trim();
          var next = parseAmount(raw);
          var text;
          if (raw === '' || !isFinite(next)) {
            text = was === null
              ? 'Товар не учитывается: остаток не ограничивает продажи.'
              : 'Сейчас на точке: <b>' + was + ' шт</b>. Введите новое количество.';
            diffNote.className = 'form-note';
            diffNote.innerHTML = icon('info', 15) + '<span>' + text + '</span>';
            return;
          }
          var delta = next - (was === null ? 0 : was);
          if (was === null) {
            text = next === 0
              ? 'Товар будет <b>на учёте с нулём</b>: в кассе он станет «нет в наличии».'
              : 'Товар будет <b>на учёте</b>: сейчас <b>' + next + ' шт</b>.';
            diffNote.className = 'form-note info';
          } else if (!delta) {
            text = 'Количество не изменится: <b>' + next + ' шт</b>.' +
              (was < 0 ? ' Сейчас остаток минусовой: товар продали, а прихода не было. Впишите фактическое количество — например 0, если товара нет.' : '');
            diffNote.className = 'form-note' + (was < 0 ? ' warn' : '');
          } else {
            text = 'Было <b>' + was + ' шт</b> → станет <b>' + next + ' шт</b> (' +
              (delta > 0 ? '+' : '−') + Math.abs(delta) + ' в «Корректировке»).' +
              (was < 0 ? ' Минус убираем: это не поставка, а выравнивание остатка.' : '');
            diffNote.className = 'form-note ' + (delta > 0 ? 'info' : 'warn');
          }
          diffNote.innerHTML = icon('info', 15) + '<span>' + text + '</span>';
        }

        qtyInput.addEventListener('input', paintDiff);
        if (productSel) productSel.addEventListener('change', function () {
          qtyInput.value = pickedQty() === null ? '' : pickedQty();
          paintDiff();
        });
        el.querySelectorAll('[data-add]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var base = parseAmount(qtyInput.value);
            if (!isFinite(base)) base = pickedQty() === null ? 0 : pickedQty();
            var add = Number(btn.getAttribute('data-add'));
            qtyInput.value = String(Math.max(0, base + add));
            paintDiff();
            qtyInput.focus();
          });
        });
        paintDiff();

        el.querySelector('#stockCancel').addEventListener('click', close);
        var removeBtn = el.querySelector('#stockRemove');
        if (removeBtn) {
          removeBtn.addEventListener('click', async function () {
            var product = presetProduct;
            var ok = await confirmDialog({
              title: 'Убрать из учёта?',
              message: 'Остаток товара «' + esc(product ? product.name : '') + '» на этой точке перестанет учитываться, и в кассе он будет продаваться без ограничения. История движений по нему скроется.',
              confirmText: 'Убрать',
              danger: true
            });
            if (!ok) return;
            untrackStock(pointId, product.id);
            close();
            toast('Товар убран из учёта: продаётся без ограничения');
            if (args.onDone) args.onDone();
          });
        }
        el.querySelector('#stockSave').addEventListener('click', function () {
          var productId = pickedProductId();
          if (!productId) { toast('Выберите товар', 'error'); return; }
          var raw = qtyInput.value.trim();
          var qty = parseAmount(raw);
          if (raw === '' || !isFinite(qty) || qty < 0) {
            toast('Укажите корректное количество', 'error');
            qtyInput.focus();
            return;
          }
          var product = getProduct(productId);
          var before = pickedQty();
          var note = noteInput.value.trim();
          var res = stockRow(pointId, productId)
            ? setStockQty(pointId, productId, qty, note || 'Корректировка остатка', user)
            : trackStock(pointId, productId, qty, note || 'Взято на учёт', user);
          close();
          if (res && res.error) { toast(res.error, 'error'); return; }
          toast('«' + (product ? product.name : '') + '»: ' +
            (before === null ? 'было не учтено' : 'было ' + before + ' шт') +
            ' → стало ' + qty + ' шт', 'success', 4200);
          if (args.onDone) args.onDone();
        });
      }
    });
  }

  /**
   * Перевод остатка с другой точки на эту: одна кнопка вместо двух правок руками.
   * Остаток на точке 0, а товар лежит на другой — это и есть случай «в остатках есть,
   * а продавец видит «нет»». Кнопка появляется только в такой строке и только у того,
   * кто вправе править остатки.
   */
  function openTransferModal(args) {
    var user = args.user;
    var pointId = args.pointId;
    var product = args.product;
    if (!product) return;
    var sources = stockElsewhere(pointId, product.id);
    if (!sources.length) { toast('На других точках этого товара нет', 'warn'); return; }
    var hereRow = stockRow(pointId, product.id);
    var hereQty = hereRow ? (Number(hereRow.qty) || 0) : 0;
    var toName = pointName(pointId);
    openModal({
      title: 'Перевести остаток',
      subtitle: product.name + ' · на «' + toName + '» сейчас ' + hereQty + ' шт',
      size: 'sm',
      body:
        '<div style="display:flex;flex-direction:column;gap:14px">' +
          '<div class="field"><label for="transferFrom">Откуда перевести</label>' +
            '<select class="select" id="transferFrom">' +
              sources.map(function (s) {
                return '<option value="' + s.pointId + '">' + esc(s.name) + ' — ' + s.qty + ' шт</option>';
              }).join('') +
            '</select></div>' +
          '<div class="field"><label for="transferQty">Сколько штук</label>' +
            '<input class="input" id="transferQty" inputmode="numeric" value="' + sources[0].qty + '"></div>' +
          '<div class="form-note info">' + icon('info', 15) +
            '<span>Остаток уйдёт с выбранной точки на «' + esc(toName) + '»: два движения — минус там, плюс здесь. В истории склада это будет подписано как <b>перевод</b>, поставкой не станет.</span></div>' +
        '</div>',
      footer:
        '<button type="button" class="btn btn-secondary" id="transferCancel">Отмена</button>' +
        '<button type="button" class="btn btn-primary" id="transferGo">' + icon('check', 16) + ' Перевести</button>',
      onMount: function (el, close) {
        var fromSel = el.querySelector('#transferFrom');
        var qtyInput = el.querySelector('#transferQty');
        el.querySelector('#transferCancel').addEventListener('click', close);
        el.querySelector('#transferGo').addEventListener('click', function () {
          var res = transferStock({
            productId: product.id,
            fromPointId: fromSel.value,
            toPointId: pointId,
            qty: qtyInput.value
          }, user);
          if (res && res.error) { toast(res.error, 'error'); qtyInput.focus(); return; }
          close();
          toast('Переведено ' + res.qty + ' шт: «' + (res.from.name || pointName(res.from.id)) + '» → «' + toName + '»', 'success', 4200);
          if (args.onDone) args.onDone();
        });
      }
    });
  }

  function supplyDetailHtml(supply) {
    return '<div class="flex between wrap gap-8" style="margin-bottom:12px">' +
        '<div><div class="semibold">Поставка на склад</div>' +
          '<div class="muted tiny">' + fmtDateTime(supply.createdAt) + ' · ' + esc(supply.userName || '') + '</div></div>' +
        '<span class="badge neutral">' + (supply.code || '') + '</span>' +
      '</div>' +
      '<div class="table-wrap"><table class="tbl"><thead><tr><th>Товар</th><th class="text-right">Кол-во</th></tr></thead><tbody>' +
        supply.items.map(function (it) {
          return '<tr><td><div class="cell-main truncate" style="max-width:260px">' + esc(it.name) + '</div></td>' +
            '<td class="text-right"><span class="badge neutral">' + it.qty + ' шт</span></td></tr>';
        }).join('') +
      '</tbody></table></div>' +
      '<div class="pay-totals" style="margin-top:12px">' +
        '<div class="row total"><span class="nm">Всего единиц</span><span class="val">' + supply.totalQty + ' шт</span></div>' +
      '</div>';
  }

  function openSupplyDetail(supply, opts) {
    opts = opts || {};
    openModal({
      title: 'Поставка ' + (supply.code || ''),
      subtitle: (supply.pointName || pointName(supply.pointId)),
      size: 'sm',
      body: supplyDetailHtml(supply),
      footer:
        (opts.canDelete ? '<button type="button" class="btn btn-danger-soft" id="supplyDel">' + icon('trash', 15) + ' Отменить поставку</button>' : '') +
        '<button type="button" class="btn btn-secondary" data-close>Закрыть</button>',
      onMount: function (el, close) {
        el.querySelector('[data-close]').addEventListener('click', close);
        var del = el.querySelector('#supplyDel');
        if (del) del.addEventListener('click', async function () {
          var ok = await confirmDialog({
            title: 'Отменить поставку?',
            message: 'Товары поставки <b>' + esc(supply.code || '') + '</b> будут списаны со склада, запись удалена из статистики.',
            confirmText: 'Отменить поставку',
            danger: true
          });
          if (!ok) return;
          deleteSupply(supply.id, opts.actor);
          close();
          toast('Поставка отменена');
          if (opts.onDeleted) opts.onDeleted();
        });
      }
    });
  }

  function openSuppliesModal(args) {
    var pointId = args.pointId;
    var actor = args.user;
    var canDelete = actor.role === 'admin';
    function listHtml() {
      var list = DB.supplies.filter(function (x) { return x.pointId === pointId; })
        .sort(function (a, b) { return b.createdAt - a.createdAt; });
      if (!list.length) return '<div class="tbl-empty">Поставок на эту точку ещё не было</div>';
      return '<div class="table-wrap"><table class="tbl"><thead><tr><th>Дата</th><th>Позиций</th><th>Единиц</th><th></th></tr></thead><tbody>' +
        list.map(function (sp) {
          return '<tr data-supply="' + sp.id + '" style="cursor:pointer">' +
            '<td><div class="cell-main nowrap">' + fmtDate(sp.createdAt) + '</div><div class="cell-sub">' + esc(sp.code || '') + '</div></td>' +
            '<td><span class="badge neutral">' + (sp.items || []).length + '</span></td>' +
            '<td><span class="badge neutral">' + (sp.totalQty || 0) + ' шт</span></td>' +
            '<td><span class="icon-btn">' + icon('chevronRight', 15) + '</span></td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    var handle = openModal({
      title: 'Поставки',
      subtitle: pointName(pointId),
      size: 'lg',
      body: '<div id="supplyList">' + listHtml() + '</div>',
      footer: '<button type="button" class="btn btn-secondary" data-close>Закрыть</button>',
      onMount: function (el, close) {
        el.querySelector('[data-close]').addEventListener('click', close);
        el.addEventListener('click', function (e) {
          var tr = e.target.closest('[data-supply]');
          if (!tr) return;
          var sp = DB.supplies.find(function (x) { return x.id === tr.getAttribute('data-supply'); });
          if (!sp) return;
          openSupplyDetail(sp, { actor: actor, canDelete: canDelete, onDeleted: function () {
            var box = el.querySelector('#supplyList');
            if (box) box.innerHTML = listHtml();
            if (args.onDone) args.onDone();
          } });
        });
      }
    });
    return handle;
  }

  function openSupplyModal(args) {
    var user = args.user;
    var points = user.role === 'seller' ? userPoints(user) : DB.points;
    if (!points.length) { toast('Сначала создайте точку продаж', 'warn'); return; }
    var pointId = args.pointId || points[0].id;
    var products = productsForPoint(pointId).slice().sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || ''), 'ru'); });
    if (!products.length) { toast('Сначала добавьте товары в каталог', 'warn'); return; }

    var rows = [{ productId: products[0].id, qty: '' }];

    function productOptions(selected) {
      return products.map(function (p) {
        return '<option value="' + p.id + '"' + (p.id === selected ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }).join('');
    }

    function rowHtml(r, i) {
      return '<div class="supply-row" data-row="' + i + '">' +
        '<select class="select" data-f="product">' + productOptions(r.productId) + '</select>' +
        '<input class="input" data-f="qty" inputmode="numeric" placeholder="Кол-во" value="' + esc(r.qty) + '">' +
        '<button type="button" class="icon-btn danger" data-row-remove title="Убрать">' + icon('x', 15) + '</button>' +
      '</div>';
    }

    function totals() {
      var qty = 0;
      rows.forEach(function (r) {
        qty += Math.round(Number(parseAmount(r.qty)) || 0);
      });
      return { qty: qty, positions: rows.filter(function (r) { return parseAmount(r.qty) > 0; }).length };
    }

    openModal({
      title: 'Поставка на склад',
      subtitle: 'Приход товара увеличивает остаток точки',
      size: 'lg',
      body:
        '<form id="supplyForm" class="supply-form">' +
          (points.length > 1
            ? '<div class="field"><label for="supPoint">Точка продаж</label><select class="select" id="supPoint">' +
                points.map(function (p) { return '<option value="' + p.id + '"' + (p.id === pointId ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
              '</select></div>'
            : '') +
          '<div class="field"><label>Товары в поставке</label>' +
            '<div class="supply-head"><span>Товар</span><span>Кол-во</span><span></span></div>' +
            '<div id="supplyRows"></div>' +
            '<button type="button" class="btn btn-sm btn-secondary" id="supplyAddRow" style="margin-top:8px">' + icon('plus', 14) + ' Добавить позицию</button>' +
          '</div>' +
          '<div class="form-note info">' + icon('info', 15) + '<span>Выберите товар и количество — остаток на точке увеличится, приход попадёт в историю склада и в статистику.</span></div>' +
          '<div class="pay-totals" id="supplyTotals"></div>' +
        '</form>',
      footer:
        '<button type="button" class="btn btn-secondary" id="supplyCancel">Отмена</button>' +
        '<button type="button" class="btn btn-primary" id="supplySave">' + icon('check', 16) + ' Оприходовать</button>',
      onMount: function (el, close) {
        var box = el.querySelector('#supplyRows');

        function paint() {
          box.innerHTML = rows.map(rowHtml).join('');
          box.querySelectorAll('[data-row]').forEach(function (rowEl) {
            var i = Number(rowEl.getAttribute('data-row'));
            rowEl.querySelector('[data-f="product"]').addEventListener('change', function (e) { rows[i].productId = e.target.value; });
            rowEl.querySelector('[data-f="qty"]').addEventListener('input', function (e) { rows[i].qty = e.target.value; paintTotals(); });
            rowEl.querySelector('[data-row-remove]').addEventListener('click', function () {
              if (rows.length === 1) { rows[0] = { productId: products[0].id, qty: '' }; }
              else rows.splice(i, 1);
              paint();
            });
          });
          paintTotals();
        }
        function paintTotals() {
          var t = totals();
          el.querySelector('#supplyTotals').innerHTML =
            '<div class="row total"><span class="nm">Позиций: ' + t.positions + '</span><span class="val">' + fmtNumber(t.qty) + ' шт</span></div>';
        }

        paint();
        el.querySelector('#supplyAddRow').addEventListener('click', function () {
          rows.push({ productId: products[0].id, qty: '' });
          paint();
        });
        el.querySelector('#supplyCancel').addEventListener('click', close);

        var pointSel = el.querySelector('#supPoint');
        if (pointSel) pointSel.addEventListener('change', function () {
          pointId = pointSel.value;
          products = productsForPoint(pointId).slice().sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || ''), 'ru'); });
          rows = [{ productId: products[0].id, qty: '' }];
          paint();
        });

        el.querySelector('#supplySave').addEventListener('click', function () {
          var items = rows.map(function (r) {
            return { productId: r.productId, qty: parseAmount(r.qty) };
          }).filter(function (it) { return it.qty > 0; });
          if (!items.length) {
            toast('Укажите количество хотя бы для одного товара', 'error');
            return;
          }
          var supply = addSupply({ pointId: pointId, items: items }, user);
          if (!supply) { toast('Не удалось провести поставку', 'error'); return; }
          close();
          toast('Поставка ' + supply.code + ': ' + supply.totalQty + ' шт на ' + pointName(pointId), 'success', 4200);
          if (args.onDone) args.onDone();
        });
      }
    });
  }

  window.openSupplyModal = openSupplyModal;

  window.openStockModal = openStockModal;

  /* ---------- Сверка склада: две кнопки, без ввода цифр ---------- */
  function stockCheckCard(user, pointId, ctx) {
    var check = stockCheckForDay(user.id, pointId);
    var isMismatch = check && check.result === 'mismatch';
    var statusHtml = !check
      ? badge('Не проверялся', 'badge-neutral', true)
      : (check.result === 'match' ? badge('Данные сходятся', 'badge-success', true) : badge('Данные не сходятся', 'badge-warn', true));
    return '<div class="card check-card" id="stockCheckCard">' +
      '<div class="check-card-head">' +
        '<div><h3>Сверка склада</h3><div class="sub">' + esc(pointName(pointId)) + ' · ' + fmtDateHuman(Date.now()) + '</div></div>' +
        statusHtml +
      '</div>' +
      '<div class="check-card-body">' +
        '<div class="check-q">Данные склада сходятся?</div>' +
        '<div class="check-actions">' +
          '<button type="button" class="btn ' + (check && check.result === 'match' ? 'btn-primary' : 'btn-secondary') + ' btn-lg" id="stockCheckYes"' +
            (isMismatch ? '' : '') + '>Данные сходятся</button>' +
          '<button type="button" class="btn ' + (isMismatch ? 'btn-danger-soft' : 'btn-secondary') + ' btn-lg" id="stockCheckNo">Данные не сходятся</button>' +
        '</div>' +
        (check ? '<div class="check-time">Отмечено в ' + fmtTime(check.at) + ' · ' + esc(check.userName || '') + '</div>' : '') +
      '</div>' +
    '</div>';
  }

  function bindStockCheckCard(root, user, pointId, ctx) {
    function save(result) {
      var res = saveStockCheck({ pointId: pointId, result: result }, user);
      if (res && res.error) { toast(res.error, 'error'); return; }
      toast(result === 'match' ? 'Отмечено: данные сходятся' : 'Отмечено: данные не сходятся', 'success', 4200);
      // если продавца сюда отправили с кассы — возвращаем обратно, касса уже открыта
      if (window.__returnToCashAfterCheck && ctx && ctx.navigate) {
        window.__returnToCashAfterCheck = false;
        ctx.navigate('cash');
        return;
      }
      if (ctx && ctx.rerender) ctx.rerender();
    }
    var yes = root.querySelector('#stockCheckYes');
    if (yes) yes.addEventListener('click', function () { save('match'); });
    var no = root.querySelector('#stockCheckNo');
    if (no) no.addEventListener('click', function () { save('mismatch'); });
  }

  window.renderStockCheckCard = function (container, user, pointId, ctx) {
    container.innerHTML = stockCheckCard(user, pointId, ctx);
    bindStockCheckCard(container, user, pointId, ctx);
  };

  window.renderStockTable = function (container, opts) {
    var user = opts.user;
    var pointId = opts.pointId;
    var showPointSelect = !!opts.showPointSelect;
    // Остатки меняют администратор и разработчик. Продавец видит те же цифры,
    // но править их не может — так и подписано в подсказке над таблицей.
    var canEdit = (typeof canManageStock === 'function') ? canManageStock(user) : user.role === 'admin';
    // На странице «Склад» нужны только остатки: продажи и финансы живут в кассе
    // и в «Точках продаж», дублировать их там же незачем.
    var showSalesCards = opts.salesCards !== false;
    var onChanged = opts.onChange || function () {};

    function render() {
      if (!pointId) {
        container.innerHTML = emptyState('layers', 'Выберите точку продаж', 'Остатки ведутся отдельно для каждой точки.');
        return;
      }
      var data = stockData(pointId);
      var s = stats(pointId);
      var points = user.role === 'seller' ? userPoints(user) : DB.points;
      var supplyMonth = null; // считается ниже, за выбранный период
      var supplyRecent = DB.supplies.filter(function (x) { return x.pointId === pointId; })
        .sort(function (a, b) { return b.createdAt - a.createdAt; });
      var soldMonth = 0; // считается ниже, за выбранный период

      if (!data.length) {
        container.innerHTML =
          '<div class="card">' + emptyState('package', 'На точке нет товаров', 'Добавьте товары в каталог и назначьте их этой точке.',
            user.role !== 'seller' ? '<button class="btn btn-primary" id="stockGoProducts">' + icon('plus', 16) + ' Перейти к товарам</button>' : '') + '</div>';
        var gp = container.querySelector('#stockGoProducts');
        if (gp) gp.addEventListener('click', function () { opts.ctx.navigate('products'); });
        return;
      }

      var periodInfo = stockPeriod();
      // Подписи как в отчёте склада: за один день — «вчера / поставка / продано / конец дня»,
      // за период — «на начало / поставка / продано / на конец».
      var singleDay = dayKey(new Date(periodInfo.from)) === dayKey(new Date(periodInfo.to));
      var L = singleDay
        ? { start: 'Остаток вчера', supply: 'Поставка', adjust: 'Корректировка', sold: 'Продано', writeoff: 'Списано', end: 'Конец дня' }
        : { start: 'Остаток на начало', supply: 'Поставка', adjust: 'Корректировка', sold: 'Продано', writeoff: 'Списано', end: 'Остаток на конец' };

      // Движения считаем по типу из журнала, а не по знаку разницы. Раньше любая
      // правка вверх попадала в «Поставку» (владелец привёз 1 шт, видел +3),
      // а правка вниз — в «Продано». Теперь у каждой цифры свой смысл.
      var tableRows = data.map(function (item) {
        var p = item.product, row = item.row;
        var qty = row ? row.qty : null;
        var mv = stockMovesBetween(row, periodInfo.from, periodInfo.to);
        return {
          product: p,
          row: row,
          mv: mv,
          start: qty === null ? null : qty - mv.net,
          end: qty === null ? null : qty - mv.after
        };
      });
      // Пустые колонки не показываем: за неделю без брака «Списано» только мешает.
      var showAdjust = tableRows.some(function (r) { return !!r.mv.adjust; });
      var showWriteoff = tableRows.some(function (r) { return !!r.mv.writeoff; });
      var hasNegative = tableRows.some(function (r) { return (r.start !== null && r.start < 0) || (r.end !== null && r.end < 0); });

      var rowsHtml = tableRows.map(function (item) {
        var p = item.product, row = item.row, mv = item.mv;
        var startQty = item.start, endQty = item.end;
        // Ноль на этой точке — но товар есть на другой: пишем где, иначе «нет в кассе»
        // при «3 шт на складе» в «Товарах» выглядит как пропавший товар.
        //
        // То же и когда складской строки на точке нет вовсе: в таблице стоял
        // голый прочерк, и продавец честно не понимал, что с товаром («наличие
        // есть, а она его не видит»). Прочерк остаётся, но рядом появляется
        // объяснение: где лежит остаток (админу) или кто его вносит (продавцу).
        var ownQty = row ? (Number(row.qty) || 0) : null;
        var noStockHere = (row === null || ownQty <= 0);
        var side = noStockHere ? stockElsewhere(pointId, p.id) : [];
        var sideNote = side.length
          ? (canEdit
            ? '<button type="button" class="link-btn cell-sub stock-side" data-transfer="' + p.id + '" title="Остаток лежит на другой точке. Нажмите, чтобы перевести его сюда.">' +
                esc('Перевести ' + side[0].qty + ' шт с «' + side[0].name + '»' + (side.length > 1 ? ' +' + (side.length - 1) : '')) + '</button>'
            : '<div class="cell-sub stock-side" title="Остаток на другой точке">нет остатка на этой точке</div>')
          : (row ? '' : '<div class="cell-sub stock-side">' +
              (canEdit ? 'остаток на точке не введён' : 'остаток вносит администратор') + '</div>');
        return '<tr data-stock-row data-name="' + esc(p.name.toLowerCase()) + '" data-cat="' + esc(categoryName(p.categoryId).toLowerCase()) + '">' +
          '<td class="stock-name"><div class="user-cell">' +
            '<div class="thumb" style="width:36px;height:36px;border-radius:9px;overflow:hidden;flex:0 0 auto;background:' + productGradient(p.name) + ';display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700">' +
              (p.photo ? '<img src="' + p.photo + '" alt="" style="width:100%;height:100%;object-fit:cover">' : esc(p.name.slice(0, 1).toUpperCase())) +
            '</div>' +
            '<div style="min-width:0"><div class="nm truncate">' + esc(p.name) + '</div><div class="un">' + esc(categoryName(p.categoryId)) + ' · ' + fmtMoney(p.price) + '</div>' + sideNote + '</div>' +
          '</div></td>' +
          '<td class="text-right stock-num">' + (startQty === null
            ? '<span class="muted small">—</span>'
            : '<span class="stock-qty' + (startQty < 0 ? ' neg' : '') + '"' + (startQty < 0
                ? ' title="Минус: товар продали, а прихода не было. Исправьте «Изменить» или «Пересчёт»."' : '') + '>' +
              fmtNumber(startQty) + ' шт</span>') + '</td>' +
          '<td class="text-right stock-num">' + (mv.supply
            ? '<span class="stock-qty" title="Приход по поставкам">' + (mv.supply > 0 ? '+' : '−') + fmtNumber(Math.abs(mv.supply)) + '</span>'
            : '<span class="stock-qty muted">0</span>') + '</td>' +
          (showAdjust ? '<td class="text-right stock-num">' + (mv.adjust
            ? '<span class="stock-qty" style="color:' + (mv.adjust > 0 ? 'var(--success-600)' : 'var(--danger-600)') + '" title="Ручные правки, пересчёт, сверка — не поставка и не продажа">' +
              (mv.adjust > 0 ? '+' : '−') + fmtNumber(Math.abs(mv.adjust)) + '</span>'
            : '<span class="stock-qty muted">0</span>') + '</td>' : '') +
          '<td class="text-right stock-num">' + (mv.sold
            ? '<span class="stock-qty" title="' + (mv.sold > 0 ? 'Продано по чекам' : 'Возвратов больше, чем продаж') + '">' +
              (mv.sold > 0 ? '−' : '+') + fmtNumber(Math.abs(mv.sold)) + '</span>'
            : '<span class="stock-qty muted">0</span>') + '</td>' +
          (showWriteoff ? '<td class="text-right stock-num">' + (mv.writeoff
            ? '<span class="stock-qty" style="color:var(--danger-600)" title="Списано: брак, порча, потеря">−' + fmtNumber(mv.writeoff) + '</span>'
            : '<span class="stock-qty muted">0</span>') + '</td>' : '') +
          '<td class="text-right stock-num">' + (endQty === null
            ? '<span class="muted small">—</span>'
            : '<span class="stock-qty' + (endQty < 0 ? ' neg' : '') + '">' + fmtNumber(endQty) + ' шт</span>') + '</td>' +
          '<td class="hide-sm">' + (row
            ? '<div class="muted small nowrap">' + fmtDateTime(row.updatedAt) + '</div>' +
              (row.history && row.history[0] ? '<div class="cell-sub truncate" style="max-width:170px" title="' + esc(row.history[0].note) + '">' + esc(row.history[0].note) + '</div>' : '')
            : '<span class="muted small">—</span>') + '</td>' +
          '<td class="stock-actions-td' + (canEdit ? '' : ' hide-sm') + '"><div class="actions stock-actions">' +
            (!canEdit
              ? '<span class="muted small nowrap hide-sm">только просмотр</span>'
              : (row
                ? '<button type="button" class="btn btn-sm btn-secondary stock-step" data-step="-1" data-id="' + p.id + '" title="Убавить на 1">−1</button>' +
                  '<button type="button" class="btn btn-sm btn-secondary stock-step" data-step="1" data-id="' + p.id + '" title="Прибавить 1">+1</button>' +
                  '<button type="button" class="btn btn-sm btn-secondary" data-edit="' + p.id + '">Изменить</button>' +
                  '<button type="button" class="icon-btn" data-history="' + p.id + '" title="История остатка">' + icon('history', 16) + '</button>'
                : '<button type="button" class="btn btn-sm btn-primary" data-edit="' + p.id + '">Взять на учёт</button>')) +
          '</div></td>' +
        '</tr>';
      }).join('');

      // сверка: касса ↔ склад за последние 30 дней (это тот самый случай «продано 2, списано 1»)
      var auditFrom = dayKey(addDays(new Date(), -29));
      var auditTo = dayKey(new Date());
      var audit = stockAudit({ pointId: pointId, fromKey: auditFrom, toKey: auditTo });
      var duplicateRows = audit.duplicates || [];
      var auditProblems = audit.balance.length + audit.sold.length + duplicateRows.length;
      var auditList = [];
      audit.sold.slice(0, 5).forEach(function (x) {
        auditList.push('<li><b>' + esc(x.name) + '</b> — продано по чекам <b>' + fmtNumber(x.soldInSales) +
          ' шт</b>, списано со склада ' + fmtNumber(x.deducted) + ' шт' +
          (x.diff > 0 ? ' (не хватает списания на ' + fmtNumber(x.diff) + ')' : ' (лишнее списание на ' + fmtNumber(-x.diff) + ')') + '</li>');
      });
      audit.balance.slice(0, 5).forEach(function (x) {
        auditList.push('<li><b>' + esc(x.name) + '</b> — остаток ' + fmtNumber(x.qty) + ' шт, по журналу движений ' +
          fmtNumber(x.ledger) + ' шт</li>');
      });
      if (audit.negative.length) {
        auditList.push('<li>Минус на складе: <b>' + audit.negative.length + '</b> поз. — ' +
          audit.negative.slice(0, 3).map(function (x) { return esc(x.name) + ' (' + x.qty + ')'; }).join(', ') +
          (audit.negative.length > 3 ? ' и ещё ' + (audit.negative.length - 3) : '') +
          '. Минус значит, что товар продали, а прихода не было: выровняйте остаток кнопкой «Изменить» или «Пересчётом» — это будет корректировка, а не поставка.</li>');
      }
      var auditCard =
        '<div class="card" style="margin-bottom:16px">' +
          '<div class="card-head" style="padding-bottom:10px">' +
            '<div><h3 style="display:flex;align-items:center;gap:8px">' +
              (auditProblems
                ? '<span style="color:var(--danger)">' + icon('alert', 18) + '</span> Сверка склада с кассой: есть расхождения'
                : '<span style="color:var(--success, #16a34a)">' + icon('check', 18) + '</span> Склад и касса сходятся') +
            '</h3><div class="sub">' +
              (auditProblems
                ? 'Найдено: ' + audit.sold.length + ' по продажам, ' + audit.balance.length + ' по остаткам, ' + duplicateRows.length + ' дублей строк.'
                : 'Продажи, списания и остатки совпадают за ' + fmtDate(parseDayKey(auditFrom)) + ' — ' + fmtDate(parseDayKey(auditTo)) + '.') +
              ' <span class="tiny muted">данные на ' + freshnessLabel() + '</span>' +
            '</div></div>' +
          '</div>' +
          (duplicateRows.length ? '<div class="card-body" style="padding-top:0"><div class="form-note warn">' +
            icon('alert', 16) + '<span><b>Дубли склада: ' + duplicateRows.length +
            '</b>. Ни одна запись не удалена. Расчёт по общему журналу — только для проверки:</span></div><ul style="margin:8px 0 0">' +
            duplicateRows.map(function (x) { return '<li>' + esc(x.name) + ': ' +
              x.quantities.map(fmtNumber).join(' / ') + ' → ' +
              (x.previewQty === null ? 'нужна сверка' : fmtNumber(x.previewQty) + ' шт (расчёт)') + '</li>'; }).join('') +
            '</ul></div>' : '') +
        '</div>';

      /* ---- продажи именно этой точки: день / месяц / год / период ---- */
      var salesPeriod = pageState.salesPeriod || 'day';
      var nowDate = new Date();
      var todayKey = dayKey(nowDate);
      var unifiedPeriod = stockPeriod();
      var salesFromDate = new Date(unifiedPeriod.from);
      var salesToDate = new Date(unifiedPeriod.to);
      var salesLabel = unifiedPeriod.label;
      var pointSales = salesBetween(salesFromDate, salesToDate, pointId ? { pointId: pointId } : {})
        .filter(function (x) { return !x.cancelled; })
        .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      var periodSupplies = supplyTotals(suppliesBetween(salesFromDate, salesToDate, { pointId: pointId }));
      var periodSoldUnits = pointSales.reduce(function (sum, x) {
        return sum + (x.items || []).reduce(function (n, it) { return n + Math.abs(Number(it.qty) || 0); }, 0);
      }, 0);
      var pointSalesTotal = pointSales.reduce(function (sum, x) { return sum + (Number(x.total) || 0); }, 0);
      var pointSalesUnits = pointSales.reduce(function (sum, x) {
        return sum + (x.items || []).reduce(function (n, it) { return n + Math.abs(Number(it.qty) || 0); }, 0);
      }, 0);
      // Продавцу в списке чеков — только свои. Остатки, «продано» и сверка
      // склада считаются по всей точке: это склад, а не чужие деньги.
      var visibleSales = seesOnlyOwnSales(user)
        ? pointSales.filter(function (x) { return x.userId === user.id; })
        : pointSales;
      var salesRows = visibleSales.map(function (x) {
        var units = (x.items || []).reduce(function (n, it) { return n + Math.abs(Number(it.qty) || 0); }, 0);
        var itemsText = (x.items || []).map(function (it) { return (it.name || (getProduct(it.productId) || {}).name || 'Товар') + ' ×' + Math.abs(Number(it.qty) || 0); }).join(', ');
        return '<tr>' +
          '<td class="cell-main">' + fmtTime(x.createdAt) + ' <span class="cell-sub">' + fmtDateShort(x.createdAt) + '</span></td>' +
          '<td><div class="cell-main" style="font-weight:500">' + esc(x.userName || '—') + '</div><div class="cell-sub">#' + esc(x.code || '') + (x.manual ? ' · вручную' : '') + '</div></td>' +
          '<td style="max-width:220px"><div class="cell-main truncate" title="' + esc(itemsText) + '">' + esc(itemsText) + '</div><div class="cell-sub">' + units + ' шт</div></td>' +
          '<td>' + badge(paymentLabel(x.payment), paymentBadgeClass(x.payment)) +
            (x.payment === 'mixed' ? '<div class="cell-sub nowrap">нал ' + fmtCompact(x.cashAmount || 0) + ' · QR ' + fmtCompact(x.qrAmount || 0) + '</div>' : '') + '</td>' +
          '<td class="text-right"><span class="cell-main money">' + fmtMoney(x.total) + '</span></td>' +
          '<td>' + (x.receipt ? '<button class="icon-btn" data-stock-receipt="' + x.id + '" title="Посмотреть чек">' + icon('image', 16) + '</button>' : '') + '</td>' +
          '</tr>';
      }).join('');

      var salesCard =
        '<div class="card" style="margin-bottom:16px">' +
          '<div class="card-head" style="padding-bottom:10px">' +
            '<div><h3 style="display:flex;align-items:center;gap:8px">' + icon('cash', 17) +
              (seesOnlyOwnSales(user) ? ' Мои продажи' : ' Продажи на точке') + (pointId ? ' · ' + esc(pointName(pointId)) : '') + '</h3>' +
              '<div class="sub">' + esc(salesLabel) + ' · ' +
                (seesOnlyOwnSales(user)
                  ? 'ваших чеков: <b>' + fmtNumber(visibleSales.length) + '</b> на ' + fmtMoney(visibleSales.reduce(function (sum, x) { return sum + (Number(x.total) || 0); }, 0))
                  : 'продано: <b>' + fmtNumber(pointSalesTotal) + ' ' + APP_CONFIG.currency + '</b> · ' +
                    fmtNumber(pointSalesUnits) + ' шт · чеков: ' + pointSales.length) + '</div></div>' +
            '<div class="flex gap-8 wrap">' +
              '<select class="select" id="stockSalesPeriod" style="width:auto;height:36px">' +
                '<option value="day"' + (salesPeriod === 'day' ? ' selected' : '') + '>День</option>' +
                '<option value="month"' + (salesPeriod === 'month' ? ' selected' : '') + '>Месяц</option>' +
                '<option value="year"' + (salesPeriod === 'year' ? ' selected' : '') + '>Год</option>' +
                '<option value="period"' + (salesPeriod === 'period' ? ' selected' : '') + '>Период</option>' +
              '</select>' +
              (salesPeriod === 'day'
                ? '<input type="date" class="input" id="stockSalesDay" style="width:auto;height:36px" value="' + esc(pageState.salesDay) + '">'
                : '') +
              (salesPeriod === 'month'
                ? '<input type="month" class="input" id="stockSalesMonth" style="width:auto;height:36px" value="' + esc(pageState.salesMonth) + '">'
                : '') +
              (salesPeriod === 'year'
                ? '<select class="select" id="stockSalesYear" style="width:auto;height:36px">' + salesYearOptions(pageState.salesYear) + '</select>'
                : '') +
              (salesPeriod === 'period'
                ? '<input type="date" class="input" id="stockSalesFrom" style="width:auto;height:36px" value="' + esc(pageState.salesFrom || dayKey(addDays(nowDate, -29))) + '">' +
                  '<input type="date" class="input" id="stockSalesTo" style="width:auto;height:36px" value="' + esc(pageState.salesTo || todayKey) + '">'
                : '') +
            '</div>' +
          '</div>' +
          (visibleSales.length
            ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Время</th><th>Продавец</th><th>Товары</th><th>Оплата</th><th class="text-right">Сумма</th><th></th></tr></thead><tbody>' +
              salesRows + '</tbody></table></div>' +
              ''
            : '<div class="card-body"><div class="hint">' + (seesOnlyOwnSales(user)
                ? 'За выбранный период ваших продаж нет.'
                : 'За выбранный период продаж на этой точке нет.') + '</div></div>') +
        '</div>';

      // ---- финансы точки за тот же период, что и продажи ----
      var fin = summarize(salesFromDate.getTime(), salesToDate.getTime(), { pointId: pointId });
      var cashPure = fin.cashPure;
      var qrPure = fin.qrPure;
      var financeCard =
        '<div class="card" style="margin-bottom:16px">' +
          '<div class="card-head" style="padding-bottom:10px">' +
            '<div><h3 style="display:flex;align-items:center;gap:8px">' + icon('wallet', 17) + ' Финансы точки' +
              (pointId ? ' · ' + esc(pointName(pointId)) : '') + '</h3>' +
              '<div class="sub">' + esc(salesLabel) + ' · чеков: ' + fmtNumber(fin.salesCount) +
                ' · средний чек: ' + fmtMoney(fin.avgCheck) + '</div></div>' +
          '</div>' +
          '<div class="card-body" style="padding-top:0">' +
            '<div class="kpi-inline">' +
              '<div class="kpi-mini"><div class="l">Оборот</div><div class="v">' + fmtMoney(fin.revenue) + '</div></div>' +
              '<div class="kpi-mini"><div class="l">Наличными</div><div class="v">' + fmtMoney(cashPure) + '</div></div>' +
              '<div class="kpi-mini"><div class="l">Kaspi QR</div><div class="v">' + fmtMoney(qrPure) + '</div></div>' +
              '<div class="kpi-mini"><div class="l">Смешанная оплата</div><div class="v">' + fmtMoney(fin.mixedTotal) + '</div></div>' +
            '</div>' +
            '<div class="table-wrap" style="margin-top:12px;max-height:none">' +
              '<table class="tbl"><thead><tr>' +
                '<th>Вид оплаты</th><th class="text-right">Сумма</th><th class="text-right">Чеков</th><th class="text-right hide-sm">Доля</th>' +
              '</tr></thead><tbody>' +
                '<tr><td><span class="cell-main">Наличные</span><div class="cell-sub">без смешанных</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(cashPure) + '</span></td>' +
                  '<td class="text-right">' + fmtNumber(fin.sales.filter(function (x) { return x.payment === 'cash'; }).length) + '</td>' +
                  '<td class="text-right hide-sm">' + (fin.revenue ? Math.round(cashPure / fin.revenue * 100) + '%' : '—') + '</td></tr>' +
                '<tr><td><span class="cell-main">Kaspi QR</span><div class="cell-sub">без смешанных</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(qrPure) + '</span></td>' +
                  '<td class="text-right">' + fmtNumber(fin.sales.filter(function (x) { return x.payment === 'qr'; }).length) + '</td>' +
                  '<td class="text-right hide-sm">' + (fin.revenue ? Math.round(qrPure / fin.revenue * 100) + '%' : '—') + '</td></tr>' +
                '<tr><td><span class="cell-main">Смешанными</span><div class="cell-sub">нал ' + fmtMoney(fin.mixedCash) + ' · QR ' + fmtMoney(fin.mixedQr) + '</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(fin.mixedTotal) + '</span></td>' +
                  '<td class="text-right">' + fmtNumber(fin.mixedCount) + '</td>' +
                  '<td class="text-right hide-sm">' + (fin.revenue ? Math.round(fin.mixedTotal / fin.revenue * 100) + '%' : '—') + '</td></tr>' +
                '<tr><td><span class="cell-main">Итого наличными</span><div class="cell-sub">включая долю смешанных</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(fin.cashTotal) + '</span></td>' +
                  '<td class="text-right">—</td><td class="text-right hide-sm">' + (fin.revenue ? Math.round(fin.cashTotal / fin.revenue * 100) + '%' : '—') + '</td></tr>' +
                '<tr><td><span class="cell-main">Итого Kaspi QR</span><div class="cell-sub">включая долю смешанных</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(fin.qrTotal) + '</span></td>' +
                  '<td class="text-right">—</td><td class="text-right hide-sm">' + (fin.revenue ? Math.round(fin.qrTotal / fin.revenue * 100) + '%' : '—') + '</td></tr>' +
                '<tr><td><span class="cell-main">Расходы</span></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(fin.expenses) + '</span></td>' +
                  '<td class="text-right">' + fmtNumber(fin.expenseList.length) + '</td><td class="text-right hide-sm">—</td></tr>' +
                '<tr><td><span class="cell-main">Прибыль</span><div class="cell-sub">оборот минус расходы</div></td>' +
                  '<td class="text-right"><span class="cell-main money">' + fmtMoney(fin.profit) + '</span></td>' +
                  '<td class="text-right">—</td><td class="text-right hide-sm">—</td></tr>' +
              '</tbody></table>' +
            '</div>' +
          '</div>' +
        '</div>';

      container.innerHTML =
        auditCard +
        (showSalesCards ? salesCard + financeCard : '') +
        '<div class="kpi-inline" style="margin-bottom:16px">' +
          '<div class="kpi-mini"><div class="l">Остаток сейчас · ' + fmtNumber(s.total) + ' шт</div><div class="v">' + s.positions + ' <span class="tiny muted">поз. из ' + s.products + '</span></div></div>' +
          '<div class="kpi-mini"><div class="l">Продано · ' + esc(salesLabel) + '</div><div class="v">' + fmtNumber(periodSoldUnits) + ' <span class="tiny muted">шт · ' + fmtNumber(pointSalesTotal) + ' ' + APP_CONFIG.currency + '</span></div></div>' +
          '<div class="kpi-mini"><div class="l">Поставки · ' + esc(salesLabel) + '</div><div class="v">+' + fmtNumber(periodSupplies.qty) + ' <span class="tiny muted">шт · ' + periodSupplies.count + ' док.</span></div></div>' +
          '<div class="kpi-mini"><div class="l">Заканчивается</div><div class="v" style="color:var(--warning)">' + s.low + ' <span class="tiny muted">поз.</span></div></div>' +
          '<div class="kpi-mini"><div class="l">Нет в наличии</div><div class="v" style="color:var(--danger)">' + s.out + ' <span class="tiny muted">поз.</span></div></div>' +
        '</div>' +
        '<div class="card">' +
          '<div class="card-head" style="padding-bottom:14px">' +
            '<div><h3>Остатки товаров</h3><div class="sub">' + (pointId ? esc(pointName(pointId)) : '') + '</div></div>' +
            '<div class="flex gap-8 wrap">' +
              '<div class="input-icon" style="width:190px">' + icon('search', 15) +
                '<input class="input" id="stockSearch" style="height:36px" placeholder="Найти товар…" value="' + esc(pageState.search) + '"></div>' +
              (showPointSelect && points.length > 1
                ? '<select class="select" id="stockPointSelect" style="height:36px;width:auto;min-width:150px">' +
                    points.map(function (p) { return '<option value="' + p.id + '"' + (p.id === pointId ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
                  '</select>'
                : '') +
              (canEdit && showPointSelect
                ? '<button type="button" class="btn btn-secondary btn-sm" id="stockRecountBtn">' + icon('check', 15) + ' Пересчёт</button>'
                : '') +
              (showPointSelect
                ? (canEdit
                    ? '<button type="button" class="btn btn-primary btn-sm" id="stockSupplyBtn">' + icon('package', 15) + ' Поставка</button>'
                    : '') +
                  (canEdit ? '<button type="button" class="btn btn-secondary btn-sm" id="stockAddBtn">' + icon('plus', 15) + ' Добавить остаток</button>' : '')
                : '') +
            '</div>' +
          '</div>' +
          '<div class="card-body" style="padding:0 20px 6px"><div class="tiny muted">' +
            (canEdit
              ? 'Остаток меняется кнопками «−1 / +1» или «Изменить» в строке товара; текущее количество — в колонке «' + esc(L.end) + '». «Пересчёт» — когда нужно вписать фактическое количество по всем товарам сразу. Правка через «Изменить» — это корректировка: поставка и продажи от неё не меняются.'
              : 'Остатки вносит и правит администратор. Вы видите актуальные цифры; сверку остатка можно сделать на этой же странице выше.') +
          '</div>' +
          '<div class="tiny muted" style="margin-top:6px">' + esc(L.start) + ' + ' + esc(L.supply) +
            (showAdjust ? ' + ' + esc(L.adjust) : '') + ' − ' + esc(L.sold) +
            (showWriteoff ? ' − ' + esc(L.writeoff) : '') + ' = ' + esc(L.end) +
            '. Правка через «Изменить» — это корректировка, а не поставка.' +
          '</div>' +
          (hasNegative
            ? '<div class="tiny" style="margin-top:6px;color:var(--danger)">Минус в остатке значит, что товар продали без прихода (или списали больше, чем было). Исправляется «Изменить» или «Пересчётом» — не поставкой задним числом.</div>'
            : '') +
          '</div>' +
          '<div class="card-body" style="padding-top:0">' +
            // На телефоне таблица шире экрана: первая колонка закреплена, а
            // длинные подписи меняются на короткие («Остаток вчера» → «Было»).
            // Иначе продавец листает вправо и видит только цифры без названий —
            // это и читалось как «неполный склад».
            '<div class="table-wrap"><table class="tbl tbl-sticky" id="stockTable"><thead><tr>' +
              // Графы «Остаток» больше нет: то же число уже есть в «' + L.end + '»
              // (за сегодня «Конец дня» = текущий остаток). Две одинаковые
              // цифры под разными названиями только путали.
              '<th class="stock-name">Товар</th>' +
              '<th class="text-right" data-short="Было">' + esc(L.start) + '</th>' +
              '<th class="text-right" data-short="Приход">' + esc(L.supply) + '</th>' +
              (showAdjust ? '<th class="text-right" data-short="Правка">' + esc(L.adjust) + '</th>' : '') +
              '<th class="text-right">' + esc(L.sold) + '</th>' +
              (showWriteoff ? '<th class="text-right" data-short="Списано">' + esc(L.writeoff) + '</th>' : '') +
              '<th class="text-right" data-short="Конец">' + esc(L.end) + '</th>' +
              '<th class="hide-sm">Обновлено</th><th class="stock-actions-th' + (canEdit ? '' : ' hide-sm') + '" style="width:250px"></th>' +
            '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>' +
          '</div>' +
        '</div>' +
        '<div class="card" style="margin-top:16px">' +
          '<div class="card-head">' +
            '<div><h3>Поставки на точку</h3><div class="sub">' + (supplyRecent.length ? supplyRecent.length + ' ' + plural(supplyRecent.length, 'поставка', 'поставки', 'поставок') + ' · последняя ' + fmtDateTime(supplyRecent[0].createdAt) : 'Пока не было') + '</div></div>' +
            (supplyRecent.length
              ? '<button type="button" class="btn btn-sm btn-secondary" id="stockSupplyAll">Все поставки' + icon('chevronRight', 14) + '</button>'
              : '') +
          '</div>' +
          '<div class="card-body" style="padding-top:10px">' +
            '<div id="stockSupplyRecentBox">' + (supplyRecent.length
              ? '<div class="table-wrap"><table class="tbl"><thead><tr><th>Дата</th><th>Позиций</th><th>Единиц</th><th></th></tr></thead><tbody>' +
                  supplyRecent.slice(0, 5).map(function (sp) {
                    return '<tr data-recent-supply="' + sp.id + '" style="cursor:pointer">' +
                      '<td><div class="cell-main nowrap">' + fmtDate(sp.createdAt) + '</div><div class="cell-sub">' + esc(sp.code || '') + '</div></td>' +
                      '<td><span class="badge neutral">' + (sp.items || []).length + '</span></td>' +
                      '<td><span class="badge neutral">' + (sp.totalQty || 0) + ' шт</span></td>' +
                      '<td><span class="icon-btn">' + icon('chevronRight', 15) + '</span></td></tr>';
                  }).join('') + '</tbody></table></div>'
              : '<div class="muted small" style="padding:6px 0 10px">Поставок ещё не было. Нажмите «Поставка», чтобы оприходовать товар на точку.</div>') +
            '</div>' +
          '</div>' +
        '</div>';

      var searchInput = container.querySelector('#stockSearch');
      searchInput.addEventListener('input', function () {
        pageState.search = searchInput.value;
        var q = pageState.search.trim().toLowerCase();
        container.querySelectorAll('[data-stock-row]').forEach(function (tr) {
          var hay = tr.getAttribute('data-name') + ' ' + tr.getAttribute('data-cat');
          tr.style.display = hay.indexOf(q) === -1 ? 'none' : '';
        });
      });
      var salesPeriodSel = container.querySelector('#stockSalesPeriod');
      if (salesPeriodSel) salesPeriodSel.addEventListener('change', function () {
        pageState.salesPeriod = this.value;
        render();
      });
      [['stockSalesDay', 'salesDay'], ['stockSalesMonth', 'salesMonth'], ['stockSalesYear', 'salesYear'],
       ['stockSalesFrom', 'salesFrom'], ['stockSalesTo', 'salesTo']].forEach(function (pair) {
        var field = container.querySelector('#' + pair[0]);
        if (!field) return;
        field.addEventListener('change', function () {
          if (!this.value) return;
          pageState[pair[1]] = this.value;
          render();
        });
      });

      container.querySelectorAll('[data-stock-receipt]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var sale = DB.sales.find(function (x) { return x.id === btn.getAttribute('data-stock-receipt'); });
          if (!sale || !sale.receipt) { toast('У этой продажи чека нет', 'info'); return; }
          openImageViewer(sale.receipt, 'Чек об оплате', 'Продажа #' + (sale.code || '') + ' · ' + fmtMoney(sale.total));
        });
      });

      var refreshBtn = container.querySelector('#stockRefresh');
      if (refreshBtn) refreshBtn.addEventListener('click', async function () {
        var btn = this;
        btn.disabled = true;
        var api = window.POS_API;
        var res = api ? await api.syncNow({ silent: true, manual: true, pull: true, only: ['stock', 'supplies'] }) : null;
        // Сначала остатки и поставки; отчёты продаж догоняются общим проходом,
        // без увеличения общего курсора от частичной выборки.
        if (api && res && !res.error && !res.skipped) {
          setTimeout(function () { api.syncNow({ silent: true, pull: true }); }, 800);
        }
        btn.disabled = false;
        if (res && res.error) toast(res.error, 'error', 5000);
        else if (!res || res.skipped) toast(res && res.offline ? 'Нет интернета — склад пока не обновлён' : 'Синхронизация не завершена. Проверьте подключение сервера', 'warn', 5000);
        else if (res.hasMore) toast('Получена часть данных. Загрузка склада продолжается автоматически', 'info', 5000);
        else if (res.pulled) toast('Получено с сервера записей: ' + res.pulled, 'success', 3000);
        else toast('Новых записей на сервере нет', 'info', 3000);
        render();
        onChanged();
      });

      var auditFixBtn = container.querySelector('#stockAuditFix');
      if (auditFixBtn) auditFixBtn.addEventListener('click', async function () {
        // сначала свежие данные с сервера: иначе правим устаревшую картину
        // и «исправляем» одно и то же по кругу
        var api = window.POS_API;
        if (api) {
          auditFixBtn.disabled = true;
          var fresh = await api.syncNow({ silent: true, manual: true, pull: true });
          auditFixBtn.disabled = false;
          if (!fresh || fresh.error || fresh.skipped || fresh.hasMore) {
            toast('Сначала дождитесь полного обновления склада. Остатки не изменены.', 'warn', 5500);
            return;
          }
        }
        confirmDialog({
          title: 'Исправить расхождения?',
          message: 'В журнал движений будут добавлены корректирующие записи: недостающие списания по проданным товарам и выравнивание остатков. Существующие продажи и их суммы не меняются.',
          confirmText: 'Исправить',
          danger: false
        }).then(function (yesRes) {
          if (!yesRes) return;
          var res = stockRepair({ pointId: pointId, fromKey: dayKey(addDays(new Date(), -29)), toKey: dayKey(new Date()) }, user);
          if (res.error) toast(res.error, 'warn', 5500);
          else toast('Готово: выровнено остатков — ' + res.fixed + ', дописано списаний — ' + res.adjusted, 'success', 4500);
          render();
          onChanged();
        });
      });
      container.querySelectorAll('[data-edit]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var p = getProduct(btn.getAttribute('data-edit'));
          if (p) openStockModal({ user: user, pointId: pointId, product: p, onDone: function () { render(); onChanged(); } });
        });
      });
      container.querySelectorAll('[data-history]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var p = getProduct(btn.getAttribute('data-history'));
          if (p) openHistoryModal(user, pointId, p);
        });
      });
      container.querySelectorAll('[data-step]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var productId = btn.getAttribute('data-id');
          var step = Number(btn.getAttribute('data-step'));
          var row = stockRow(pointId, productId);
          if (!row) return;
          var next = Math.max(0, row.qty + step);
          if (next === row.qty) { toast('Остаток уже 0', 'warn'); return; }
          setStockQty(pointId, productId, next, step > 0 ? 'Правка остатка: +1' : 'Правка остатка: −1', user);
          render();
          onChanged();
        });
      });
      var recountBtn = container.querySelector('#stockRecountBtn');
      if (recountBtn) recountBtn.addEventListener('click', function () {
        openRecountModal({ user: user, pointId: pointId, onDone: function () { render(); onChanged(); } });
      });
      var addBtnEl = container.querySelector('#stockAddBtn');
      if (addBtnEl) addBtnEl.addEventListener('click', function () {
        openStockModal({ user: user, pointId: pointId, onDone: function () { render(); onChanged(); } });
      });
      var supplyBtn = container.querySelector('#stockSupplyBtn');
      if (supplyBtn) supplyBtn.addEventListener('click', function () {
        openSupplyModal({ user: user, pointId: pointId, onDone: function () { render(); onChanged(); } });
      });
      var supplyAll = container.querySelector('#stockSupplyAll');
      if (supplyAll) supplyAll.addEventListener('click', function () {
        openSuppliesModal({ user: user, pointId: pointId, onDone: function () { render(); onChanged(); } });
      });
      container.querySelectorAll('[data-transfer]').forEach(function (btn) {
        btn.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          var product = getProduct(btn.getAttribute('data-transfer'));
          openTransferModal({ user: user, pointId: pointId, product: product, onDone: function () { render(); onChanged(); } });
        });
      });
      container.querySelectorAll('[data-recent-supply]').forEach(function (tr) {
        tr.addEventListener('click', function () {
          var sp = DB.supplies.find(function (x) { return x.id === tr.getAttribute('data-recent-supply'); });
          if (!sp) return;
          openSupplyDetail(sp, { actor: user, canDelete: user.role === 'admin', onDeleted: function () { render(); onChanged(); } });
        });
      });
      var pointSelect = container.querySelector('#stockPointSelect');
      if (pointSelect) {
        pointSelect.addEventListener('change', function () {
          pointId = pointSelect.value;
          pageState.pointId = pointId;
          if (user.role === 'seller') setActivePoint(user, pointId);
          render();
          onChanged();
        });
      }
    }

    render();
    return { refresh: render };
  };

  function renderDayReport(container, opts) {
    var pointId = opts.pointId;
    var ctx = opts.ctx;
    var user = opts.user || currentUser();
    var todayKey = dayKey(new Date());
    var fromKey = pageState.periodFrom || dayKey(new Date());
    var toKey = pageState.periodTo || fromKey;
    if (fromKey > todayKey) fromKey = todayKey;
    if (toKey > todayKey) toKey = todayKey;
    if (toKey < fromKey) toKey = fromKey;
    pageState.periodFrom = fromKey;
    pageState.periodTo = toKey;

    var report = stockPeriodReport(pointId, fromKey, toKey);
    var single = report.single;
    var t = report.totals;
    var L = single
      ? { start: 'Остаток вчера', supply: 'Поставка сегодня', adjust: 'Корректировка', sold: 'Продано', writeoff: 'Списано', end: 'Конец дня', head: 'Отчёт по складу за день' }
      : { start: 'Остаток на начало', supply: 'Поставка за период', adjust: 'Корректировка', sold: 'Продано', writeoff: 'Списано', end: 'Остаток на конец', head: 'Отчёт по складу за период' };
    var showAdjust = !!report.hasAdjust;
    var showWriteoff = !!report.hasWriteoff;
    // админ правит числа прямо в таблице, и только в отчёте за сегодня:
    // любая правка меняет остаток на точке, а следующие цифры считаются уже от него
    var canEditQty = ((typeof canManageStock === 'function') ? canManageStock(user) : user.role === 'admin') && single && fromKey === todayKey;

    function cell(v) {
      if (v === null || v === undefined) return '<span class="muted">—</span>';
      return fmtNumber(v) + ' <span class="tiny muted">шт</span>';
    }

    // ячейка с правкой по клику
    function editCell(field, productId, current, html, opts) {
      opts = opts || {};
      var editable = canEditQty && (!opts.needTracked || !opts.zero);
      return '<td class="text-right num' + (editable ? ' qty-cell' : '') + '"' +
        (editable ? ' data-day-edit="' + field + '" data-pid="' + productId + '" data-cur="' + (current === null || current === undefined ? 0 : current) +
          '" title="Нажмите, чтобы изменить"' : '') + '>' +
        html + (editable ? '<span class="qty-edit-hint">' + icon('edit', 12) + '</span>' : '') + '</td>';
    }

    var rowsHtml = report.rows.map(function (r) {
      var zero = r.yesterday === null;
      return '<tr data-day-row data-name="' + esc((r.name + ' ' + r.category).toLowerCase()) + '">' +
        '<td class="stock-name"><div class="cell-main truncate" style="max-width:260px">' + esc(r.name) + '</div>' +
          '<div class="cell-sub">' + fmtMoney(r.price) + '</div></td>' +
        '<td class="hide-sm"><span class="badge neutral">' + esc(r.category) + '</span></td>' +
        editCell('yesterday', r.productId, zero ? 0 : r.yesterday, cell(r.yesterday)) +
        editCell('supply', r.productId, r.supply,
          (r.supply ? '<b style="color:var(--success-600)">+' + fmtNumber(r.supply) + '</b>' : '<span class="muted">0</span>'),
          { needTracked: true, zero: zero }) +
        (showAdjust ? '<td class="text-right num">' + (r.adjust
          ? '<b style="color:' + (r.adjust > 0 ? 'var(--success-600)' : 'var(--danger-600)') + '">' + (r.adjust > 0 ? '+' : '−') + fmtNumber(Math.abs(r.adjust)) + '</b>'
          : '<span class="muted">0</span>') + '</td>' : '') +
        editCell('sold', r.productId, r.sold,
          (r.sold ? '<b style="color:var(--danger-600)">−' + fmtNumber(r.sold) + '</b>' : '<span class="muted">0</span>') +
            (r.manualSold ? '<div class="cell-sub">ручных: ' + fmtNumber(r.manualSold) + '</div>' : ''),
          { needTracked: true, zero: zero }) +
        (showWriteoff ? '<td class="text-right num">' + (r.writeoff
          ? '<b style="color:var(--danger-600)" title="Списано: брак, порча, потеря">−' + fmtNumber(r.writeoff) + '</b>'
          : '<span class="muted">0</span>') + '</td>' : '') +
        editCell('end', r.productId, zero ? 0 : r.end,
          (zero ? '<span class="muted">—</span>' : '<b>' + fmtNumber(r.end) + '</b> <span class="tiny muted">шт</span>'),
          { needTracked: true, zero: zero }) +
      '</tr>';
    }).join('');

    var rangeLabel = single
      ? fmtDateHuman(parseDayKey(fromKey))
      : fmtDateHuman(parseDayKey(fromKey)) + ' — ' + fmtDateHuman(parseDayKey(toKey)) + ' · ' + report.days + ' ' + plural(report.days, 'день', 'дня', 'дней');

    function chip(key, label, active) {
      return '<button type="button" class="chip' + (active ? ' active' : '') + '" data-range="' + key + '">' + label + '</button>';
    }
    var weekFrom = dayKey(addDays(new Date(), -6));
    var monthFrom = dayKey(new Date(new Date().getFullYear(), new Date().getMonth(), 1));

    container.innerHTML =
      '<div class="day-report-head">' +
        '<label class="date-field"><span>С</span><input class="input" type="date" id="stockDayDate" value="' + fromKey + '" max="' + todayKey + '"></label>' +
        '<label class="date-field"><span>По</span><input class="input" type="date" id="stockDayTo" value="' + toKey + '" max="' + todayKey + '"></label>' +
        '<div class="date-quick">' +
          chip('today', 'Сегодня', single && fromKey === todayKey) +
          chip('yesterday', 'Вчера', single && fromKey === dayKey(addDays(new Date(), -1))) +
          chip('week', '7 дней', fromKey === weekFrom && toKey === todayKey) +
          chip('month', '30 дней', toKey === todayKey && fromKey === dayKey(addDays(new Date(), -29))) +
          chip('thisMonth', 'Этот месяц', fromKey === monthFrom && toKey === todayKey) +
        '</div>' +
        '<span class="date-result">' + rangeLabel + '</span>' +
      '</div>' +
      '<div class="kpi-inline" style="margin-bottom:16px">' +
        '<div class="kpi-mini"><div class="l">' + L.start + '</div><div class="v">' + fmtNumber(t.yesterday) + ' <span class="tiny muted">шт</span></div></div>' +
        '<div class="kpi-mini"><div class="l">' + L.supply + '</div><div class="v">+' + fmtNumber(t.supply) + '</div></div>' +
        '<div class="kpi-mini"><div class="l">' + L.sold + '</div><div class="v" style="color:var(--danger-600)">−' + fmtNumber(t.sold) + '</div></div>' +
        '<div class="kpi-mini"><div class="l">' + L.end + '</div><div class="v">' + fmtNumber(t.end) + ' <span class="tiny muted">шт</span></div></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="card-head" style="padding-bottom:14px">' +
          '<div><h3>' + L.head + '</h3><div class="sub">' + esc(pointName(pointId)) + ' · ' + rangeLabel + '</div></div>' +
          '<div class="flex gap-8 wrap">' +
            '<div class="input-icon" style="width:180px">' + icon('search', 15) +
              '<input class="input" id="dayReportSearch" style="height:36px" placeholder="Найти товар…"></div>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="dayReportExport">' + icon('download', 15) + ' Excel</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="dayReportCopy">' + icon('upload', 15) + ' Скопировать таблицу</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body" style="padding-top:0">' +
          '<div class="table-wrap"><table class="tbl tbl-sticky" id="dayReportTable"><thead><tr>' +
            '<th class="stock-name">Товар</th><th class="hide-sm">Категория</th>' +
            '<th class="text-right" data-short="Было">' + L.start + '</th>' +
            '<th class="text-right" data-short="Приход">' + L.supply + '</th>' +
            (showAdjust ? '<th class="text-right" data-short="Правка">' + L.adjust + '</th>' : '') +
            '<th class="text-right">' + L.sold + '</th>' +
            (showWriteoff ? '<th class="text-right" data-short="Списано">' + L.writeoff + '</th>' : '') +
            '<th class="text-right" data-short="Конец">' + L.end + '</th>' +
          '</tr></thead><tbody>' +
            (rowsHtml || '<tr><td colspan="' + (6 + (showAdjust ? 1 : 0) + (showWriteoff ? 1 : 0)) + '"><div class="tbl-empty">На этой точке нет товаров</div></td></tr>') +
            '<tr class="row-total"><td class="stock-name"><b>Итого</b></td><td class="hide-sm"></td>' +
              '<td class="text-right num"><b>' + fmtNumber(t.yesterday) + '</b></td>' +
              '<td class="text-right num"><b>' + (t.supply ? '+' + fmtNumber(t.supply) : '0') + '</b></td>' +
              (showAdjust ? '<td class="text-right num"><b>' + (t.adjust ? (t.adjust > 0 ? '+' : '−') + fmtNumber(Math.abs(t.adjust)) : '0') + '</b></td>' : '') +
              '<td class="text-right num"><b>' + (t.sold ? '−' + fmtNumber(t.sold) : '0') + '</b></td>' +
              (showWriteoff ? '<td class="text-right num"><b>' + (t.writeoff ? '−' + fmtNumber(t.writeoff) : '0') + '</b></td>' : '') +
              '<td class="text-right num"><b>' + fmtNumber(t.end) + '</b></td>' +
            '</tr>' +
          '</tbody></table></div>' +
        '</div>' +
      '</div>' +
      '<div class="form-note info" style="margin-top:14px">' + icon('info', 15) +
        '<span>Остаток на начало + поставки ' + (showAdjust ? '+ корректировки ' : '') + '− продажи' +
        (showWriteoff ? ' − списания' : '') + ' = остаток на конец. Продажи и поставки подтягиваются автоматически.' +
        (canEditQty
          ? ' Администратор может изменить любую цифру — «' + L.start + '», «' + L.supply + '», «' + L.sold + '», «' + L.end + '»: нажмите на число и введите новое. Все следующие цифры будут считаться от новых данных.'
          : '') + '</span>' +
      '</div>' +
      (report.manualSold
        ? '<div class="form-note warn" style="margin-top:10px">' + icon('info', 15) +
            '<span>В «Продано» входит <b>' + fmtNumber(report.manualSold) + ' шт</b> из ручных продаж за прошлые даты. Они не меняют остатки, поэтому на эту же величину стоит корректировка — отчёты за следующие дни остаются прежними.</span>' +
          '</div>'
        : '');

    var fromInput = container.querySelector('#stockDayDate');
    fromInput.addEventListener('change', function () {
      if (!fromInput.value) return;
      pageState.periodFrom = fromInput.value > todayKey ? todayKey : fromInput.value;
      if (pageState.periodTo < pageState.periodFrom) pageState.periodTo = pageState.periodFrom;
      ctx.rerender();
    });
    var toInput = container.querySelector('#stockDayTo');
    toInput.addEventListener('change', function () {
      if (!toInput.value) return;
      pageState.periodTo = toInput.value > todayKey ? todayKey : toInput.value;
      if (pageState.periodTo < pageState.periodFrom) pageState.periodFrom = pageState.periodTo;
      ctx.rerender();
    });
    container.querySelectorAll('[data-range]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-range');
        if (key === 'today') { pageState.periodFrom = todayKey; pageState.periodTo = todayKey; }
        else if (key === 'yesterday') { pageState.periodFrom = dayKey(addDays(new Date(), -1)); pageState.periodTo = pageState.periodFrom; }
        else if (key === 'week') { pageState.periodFrom = weekFrom; pageState.periodTo = todayKey; }
        else if (key === 'month') { pageState.periodFrom = dayKey(addDays(new Date(), -29)); pageState.periodTo = todayKey; }
        else if (key === 'thisMonth') { pageState.periodFrom = monthFrom; pageState.periodTo = todayKey; }
        ctx.rerender();
      });
    });

    // правка любой колонки по клику: Остаток вчера / Поставка / Продано / Конец дня
    var FIELD_LABEL = { yesterday: 'Остаток вчера', supply: 'Поставка сегодня', sold: 'Продано', end: 'Конец дня' };
    container.querySelectorAll('[data-day-edit]').forEach(function (td) {
      td.addEventListener('click', function (e) {
        if (td.querySelector('input')) return;
        e.stopPropagation();
        var field = td.getAttribute('data-day-edit');
        var productId = td.getAttribute('data-pid');
        var cur = Number(td.getAttribute('data-cur')) || 0;
        var product = getProduct(productId);
        td.innerHTML = '<input class="input qty-inline" inputmode="numeric" value="' + cur + '">';
        var input = td.querySelector('input');
        input.focus();
        input.select();
        var done = false, finished = false;
        function finish() {
          if (finished) return;
          finished = true;
          ctx.rerender();
          if (opts.onChanged) opts.onChanged();
        }
        function commit() {
          if (done) return;
          done = true;
          var raw = input.value.trim();
          var next = parseAmount(raw);
          if (raw === '' || !isFinite(next) || next < 0) {
            toast('Укажите корректное количество', 'error');
            finish();
            return;
          }
          if (next === cur) { finish(); return; }
          var res = editStockReportCell(pointId, productId, field, next, dayKey(new Date()), user);
          if (res && res.error) {
            toast(res.error, 'error');
          } else if (res && res.changed) {
            // любая правка цифры в отчёте меняет и текущий остаток — говорим об этом прямо,
            // иначе кажется, что «склад шалит» сам по себе
            var nowRow = stockRow(pointId, productId);
            toast('«' + (FIELD_LABEL[field] || '') + '» — ' + (product ? product.name : '') + ': ' + next +
              (nowRow ? ' · остаток на точке стал ' + nowRow.qty + ' шт' : ''), 'success', 4500);
          }
          finish();
        }
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
          else if (ev.key === 'Escape') { ev.preventDefault(); finish(); }
        });
        input.addEventListener('blur', commit);
      });
    });

    var search = container.querySelector('#dayReportSearch');
    if (search) search.addEventListener('input', function () {
      var q = search.value.trim().toLowerCase();
      container.querySelectorAll('[data-day-row]').forEach(function (tr) {
        tr.style.display = tr.getAttribute('data-name').indexOf(q) === -1 ? 'none' : '';
      });
    });

    function headerRow() {
      return showAdjust
        ? ['Товар', 'Категория', L.start, L.supply, L.adjust, L.sold, L.end]
        : ['Товар', 'Категория', L.start, L.supply, L.sold, L.end];
    }
    function rowCells(r) {
      var cells = [r.name, r.category, r.yesterday === null ? '—' : r.yesterday, r.supply];
      if (showAdjust) cells.push(r.adjust);
      cells.push(r.sold, r.end === null ? '—' : r.end);
      return cells;
    }
    function totalCells() {
      var cells = ['Итого', '', t.yesterday, t.supply];
      if (showAdjust) cells.push(t.adjust);
      cells.push(t.sold, t.end);
      return cells;
    }

    container.querySelector('#dayReportCopy').addEventListener('click', function () {
      var lines = [headerRow().join('\t')];
      report.rows.forEach(function (r) { lines.push(rowCells(r).join('\t')); });
      lines.push(totalCells().join('\t'));
      var text = lines.join('\n');
      function fallbackCopy() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); toast('Таблица скопирована — вставьте в Excel', 'success'); }
        catch (e) { toast('Не удалось скопировать', 'error'); }
        ta.remove();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          toast('Таблица скопирована — вставьте в Excel', 'success');
        }).catch(fallbackCopy);
      } else fallbackCopy();
    });

    container.querySelector('#dayReportExport').addEventListener('click', function () {
      var rows = [headerRow()];
      report.rows.forEach(function (r) {
        var line = rowCells(r).slice();
        line[2] = r.yesterday === null ? '' : r.yesterday;
        line[line.length - 1] = r.end === null ? '' : r.end;
        rows.push(line);
      });
      rows.push(totalCells());
      var name = single ? ('otchet_sklad_' + fromKey + '.xlsx') : ('otchet_sklad_' + fromKey + '_' + toKey + '.xlsx');
      PosXlsx.downloadXlsx(name, [
        { name: single ? 'Отчёт за день' : 'Отчёт за период', rows: rows }
      ]);
      toast('Отчёт по складу выгружен', 'success');
    });
  }

  PAGES.stock = {
    render: function (root, ctx) {
      var user = ctx.user;
      var isSeller = user.role === 'seller';
      var points = isSeller ? userPoints(user) : DB.points;

      if (isSeller && !points.length) {
        root.innerHTML = '<div class="page">' +
          '<div class="page-head"><div><h1>Склад</h1><div class="sub">Остатки товаров</div></div></div>' +
          '<div class="card">' + emptyState('pin', 'Вам не назначена точка продаж', 'Обратитесь к администратору для назначения точки.', '') + '</div>' +
          '</div>';
        return;
      }
      // у продавца склад всегда на активной точке (её же переключает шапка)
      if (isSeller) {
        var activePt = activePointId(user);
        if (activePt) pageState.pointId = activePt;
      }
      if (!pageState.pointId || !getPoint(pageState.pointId)) {
        pageState.pointId = isSeller ? activePointId(user) : defaultPointId();
      }
      if (isSeller && userPointIds(user).indexOf(pageState.pointId) === -1) {
        pageState.pointId = activePointId(user);
      }
      var pointId = pageState.pointId;

      root.innerHTML =
        '<div class="page">' +
          '<div class="page-head">' +
            '<div><h1>Склад</h1><div class="sub">' + (pointId ? esc(pointName(pointId)) + ' · остатки и отчёт по складу' : 'Остатки и отчёт по складу') + '</div></div>' +
            '<div class="page-actions">' +
              (points.length > 1 && !isSeller
                ? '<select class="select" id="stockPagePoint" style="width:auto;height:40px;min-width:170px">' +
                    points.map(function (p) { return '<option value="' + p.id + '"' + (p.id === pointId ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
                  '</select>'
                : '') +
              (user.role === 'admin'
                ? '<button type="button" class="btn btn-primary" id="stockPageSupply">' + icon('package', 16) + ' Поставка</button>'
                : '') +
              (user.role !== 'seller'
                ? '<button type="button" class="btn btn-secondary" id="stockPageAdd">' + icon('plus', 16) + ' Добавить остаток</button>'
                : '') +
              ((typeof canManageStock === 'function' ? canManageStock(user) : user.role === 'admin')
                ? '<button type="button" class="btn btn-secondary" id="stockPageRecount">' + icon('check', 16) + ' Пересчёт</button>'
                : '') +
            '</div>' +
          '</div>' +
          '<div id="stockHint"></div>' +
          '<div id="stockCheckBox"></div>' +
          '<div id="stockQtyBox"></div>' +
          '<div id="stockSection"></div>' +
        '</div>';

      // Честная подсказка вместо пустой таблицы: остатков на точке нет,
      // товаров не назначено или данные с сервера ещё не пришли.
      var hintBox = root.querySelector('#stockHint');
      if (hintBox && pointId) {
        var pointRow = (typeof pointStockSummary === 'function' ? pointStockSummary() : []).filter(function (r) { return r.id === pointId; })[0] || { rows: 0, qty: 0, products: 0 };
        var apiRef = window.POS_API;
        var canPull = !!(apiRef && apiRef.ensureServerData && apiRef.isServerConfigured && apiRef.isServerConfigured());
        var syncAt = apiRef && apiRef.syncStatus ? apiRef.syncStatus().lastSyncAt : 0;
        var pullBtn = canPull
          ? '<button type="button" class="btn btn-secondary btn-sm" id="stockPull">' + icon('cloud', 15) + ' Обновить с сервера</button>'
          : '';
        if (!pointRow.rows && !pointRow.products) {
          hintBox.innerHTML = '<div class="card" style="padding:14px 16px;margin-bottom:12px">' +
            '<div style="font-weight:600;margin-bottom:4px">' + icon('alert', 16) + ' На точке «' + esc(pointName(pointId)) + '» нет ни товаров, ни остатков</div>' +
            '<div class="tiny muted">На эту точку не назначен ни один товар. Назначить товары можно в разделе «Товары» — после этого они появятся в кассе и на складе.</div>' +
            (pullBtn ? '<div class="flex gap-8 wrap" style="margin-top:10px">' + pullBtn + '</div>' : '') +
            '</div>';
        } else if (!pointRow.rows) {
          hintBox.innerHTML = '<div class="card" style="padding:14px 16px;margin-bottom:12px">' +
            '<div style="font-weight:600;margin-bottom:4px">' + icon('info', 16) + ' На точке «' + esc(pointName(pointId)) + '» остатки ещё не внесены</div>' +
            '<div class="tiny muted">Товаров на точке: ' + pointRow.products + '. Остатки вводит администратор — в разделе «Склад» кнопкой «Добавить остаток» или поставкой. ' +
              (syncAt ? 'Последняя синхронизация: ' + fmtDate(syncAt) + ', ' + fmtTime(syncAt) + '.' : 'Данные с сервера ещё не приходили.') + '</div>' +
            (pullBtn ? '<div class="flex gap-8 wrap" style="margin-top:10px">' + pullBtn + '</div>' : '') +
            '</div>';
        }
        var pull = root.querySelector('#stockPull');
        if (pull) {
          pull.addEventListener('click', async function () {
            setButtonBusy(pull, true, 'Обновляем…');
            try {
              await apiRef.ensureServerData({ silent: false });
              toast('Данные с сервера получены', 'success');
            } catch (e) {
              toast('Не удалось получить данные с сервера', 'error');
            }
            setButtonBusy(pull, false);
            ctx.rerender();
          });
        }
      }

      // продавцу сверху — карточка сверки с двумя кнопками
      var checkBox = root.querySelector('#stockCheckBox');
      if (checkBox && user.role === 'seller') {
        guardBlock('Склад · сверка', function () {
          checkBox.innerHTML = stockCheckCard(user, pointId, ctx);
          bindStockCheckCard(checkBox, user, pointId, ctx);
        }, checkBox);
      } else if (checkBox) {
        checkBox.remove();
      }

      // Текущие остатки — на этой же странице: количество меняется здесь,
      // а не «где-то в другом разделе». Ниже — отчёт за день за тот же склад.
      var qtyBox = root.querySelector('#stockQtyBox');
      if (qtyBox && pointId) {
        guardBlock('Склад · остатки', function () {
          window.renderStockTable(qtyBox, {
            user: user,
            pointId: pointId,
            ctx: ctx,
            showPointSelect: false,
            salesCards: false,
            onChange: function () { ctx.rerender(); }
          });
        }, qtyBox);
      }

      var section = root.querySelector('#stockSection');
      guardBlock('Склад · отчёт за день', function () {
        renderDayReport(section, { user: user, pointId: pointId, ctx: ctx });
      }, section);

      var pageRecount = root.querySelector('#stockPageRecount');
      if (pageRecount) pageRecount.addEventListener('click', function () {
        openRecountModal({ user: user, pointId: pointId, onDone: function () { ctx.rerender(); } });
      });

      var pageAdd = root.querySelector('#stockPageAdd');
      if (pageAdd) pageAdd.addEventListener('click', function () {
        openStockModal({ user: user, pointId: pointId, onDone: function () { ctx.rerender(); } });
      });
      var pageSupply = root.querySelector('#stockPageSupply');
      if (pageSupply) pageSupply.addEventListener('click', function () {
        openSupplyModal({ user: user, pointId: pointId, onDone: function () { ctx.rerender(); } });
      });
      var pointSelect = root.querySelector('#stockPagePoint');
      if (pointSelect) {
        pointSelect.addEventListener('change', function () {
          pageState.pointId = pointSelect.value;
          if (isSeller) setActivePoint(user, pointSelect.value);
          ctx.rerender();
        });
      }
    }
  };
})();
