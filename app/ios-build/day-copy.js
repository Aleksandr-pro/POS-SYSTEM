/* ============================================================
   POS Контроль — «Копия дня»
   ------------------------------------------------------------
   Вечером админ должен быть уверен, что за день ничего не пропало.
   Для этого три раза за вечер (17:30, 21:00, 23:30) устройство
   снимает слепок дня: сколько чеков и на какую сумму по каждой точке.

   Слепок считается по тем же записям, что видит касса, поэтому
   цифры совпадают с разделом продаж один в один. Он ничего не
   исправляет и не удаляет — только запоминает состояние.

   Если приложение было закрыто в момент слепка, он снимается при
   следующем открытии и помечается «снят позже».

   Копии живут только на устройстве (в общую базу не отправляются):
   это страховка «что было видно в этот момент».
   ============================================================ */
(function () {
  'use strict';

  var SLOTS = [
    { key: '17:30', h: 17, m: 30 },
    { key: '21:00', h: 21, m: 0 },
    { key: '23:30', h: 23, m: 30 }
  ];
  var KEEP_COPIES = 400;        // ~130 дней по 3 слепка: слепок лёгкий
  var TICK_EVERY = 60 * 1000;   // проверяем раз в минуту
  var timer = null;

  function copies() {
    if (typeof DB === 'undefined' || !DB) return [];
    if (!Array.isArray(DB.dayCopies)) DB.dayCopies = [];
    return DB.dayCopies;
  }

  function dateKeyOf(ms) {
    return typeof dayKey === 'function' ? dayKey(ms) : new Date(ms).toISOString().slice(0, 10);
  }

  function startOf(ms) {
    if (typeof startOfDay === 'function') return startOfDay(new Date(ms));
    var d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /** Момент, когда должен быть снят слепок `slot` за день `ms`. */
  function slotTime(ms, slot) {
    var d = new Date(startOf(ms));
    d.setHours(slot.h, slot.m, 0, 0);
    return d.getTime();
  }

  function pointName(id) {
    if (!id) return 'Без точки';
    var point = (DB.points || []).filter(function (p) { return p && p.id === id; })[0];
    return (point && point.name) || 'Точка удалена';
  }

  function userName(id, fallback) {
    var user = (DB.users || []).filter(function (u) { return u && u.id === id; })[0];
    return (user && user.fullName) || fallback || 'Не указан';
  }

  /**
   * Считает слепок за день по тем же продажам, что в разделе «Продажи».
   * Ничего не меняет — только читает.
   */
  function buildCopy(ms, slotKey, late, cutoff) {
    var from = startOf(ms);
    var to = from + 86400000;
    var key = dateKeyOf(from);
    // Слепок 17:30 показывает состояние НА 17:30, даже если снимается позже
    // (приложение было закрыто). Иначе сравнение «было/стало» теряет смысл.
    var until = Math.min(Number(cutoff) || Date.now(), to);
    if (until < from) until = from;
    var sales = (DB.sales || []).filter(function (sale) {
      return sale && Number(sale.createdAt) >= from && Number(sale.createdAt) < until;
    });

    var total = 0;
    var cash = 0;
    var qr = 0;
    var byPoint = {};
    var byUser = {};

    sales.forEach(function (sale) {
      var sum = Number(sale.total) || 0;
      total += sum;
      // если разбивка по способу оплаты не заполнена — считаем всё наличными,
      // ровно как это делает раздел продаж при показе
      var saleCash = Number(sale.cashAmount) || 0;
      var saleQr = Number(sale.qrAmount) || 0;
      if (!saleCash && !saleQr) saleCash = sum;
      cash += saleCash;
      qr += saleQr;

      var pid = sale.pointId || '';
      if (!byPoint[pid]) byPoint[pid] = { id: pid, name: pointName(pid), count: 0, total: 0 };
      byPoint[pid].count += 1;
      byPoint[pid].total += sum;

      var uid = sale.userId || '';
      var uname = userName(uid, sale.userName);
      if (!byUser[uname]) byUser[uname] = { name: uname, count: 0, total: 0 };
      byUser[uname].count += 1;
      byUser[uname].total += sum;
    });

    var points = Object.keys(byPoint).map(function (k) { return byPoint[k]; })
      .sort(function (a, b) { return b.total - a.total; });
    // Продавцов храним укороченным списком: слепок не должен раздувать базу.
    var sellers = Object.keys(byUser).map(function (k) { return byUser[k]; })
      .sort(function (a, b) { return b.total - a.total; })
      .slice(0, 15);

    return {
      id: key + '#' + slotKey,
      date: key,
      slot: slotKey,
      at: Date.now(),
      asOf: until,
      late: !!late,
      count: sales.length,
      total: total,
      cash: cash,
      qr: qr,
      points: points,
      sellers: sellers
    };
  }

  function trim() {
    var list = copies();
    if (list.length <= KEEP_COPIES) return;
    // оставляем самые свежие, порядок восстанавливаем по времени
    list.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    DB.dayCopies = list.slice(list.length - KEEP_COPIES);
  }

  function store(copy) {
    var list = copies().filter(function (c) { return c && c.id !== copy.id; });
    list.push(copy);
    list.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    DB.dayCopies = list;
    trim();
    // в резервную копию базы слепок попадает вместе с остальными данными.
    // Если места в хранилище впритык — расстаёмся со старыми слепками,
    // но никогда с продажами.
    if (typeof saveDB === 'function') {
      try {
        saveDB();
      } catch (e) {
        DB.dayCopies = copies().slice(-40);
        try { saveDB(); } catch (e2) { /* сохранение само сообщит о проблеме */ }
      }
    }
    return copy;
  }

  /** Снимает слепок вручную (кнопка «Сделать копию сейчас»). */
  function capture(opts) {
    var options = opts || {};
    var ms = options.date ? startOf(options.date) : Date.now();
    if (options.slot) {
      return store(buildCopy(ms, options.slot, !!options.late, cutoffFor(ms, options.slot)));
    }
    // ручной слепок: «как сейчас» — своим временем, чтобы не подменять
    // плановые 17:30 / 21:00 / 23:30 цифрами другого часа
    var d = new Date();
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    var label = p(d.getHours()) + ':' + p(d.getMinutes());
    return store(buildCopy(ms, label, false, Date.now()));
  }

  /** Момент, на который снят слепок для этого слота. */
  function cutoffFor(ms, slotKey) {
    var slot = null;
    SLOTS.forEach(function (s) { if (s.key === slotKey) slot = s; });
    return slot ? slotTime(ms, slot) : Date.now();
  }

  function has(dateKey, slotKey) {
    return copies().some(function (c) { return c && c.date === dateKey && c.slot === slotKey; });
  }

  function list(dateKey) {
    var target = dateKey || dateKeyOf(Date.now());
    return copies().filter(function (c) { return c && c.date === target; })
      .sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
  }

  function last(dateKey) {
    var items = list(dateKey);
    return items.length ? items[items.length - 1] : null;
  }

  function lastAny() {
    var items = copies().slice().sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    return items.length ? items[0] : null;
  }

  /**
   * Сравнение слепков: следим, чтобы число чеков не уменьшалось.
   * Рост — это нормально (вечером продажи идут). Уменьшение значит,
   * что чек исчез: либо его удалили (видно в «Изменениях»), либо
   * случилась потеря.
   */
  function compare(dateKey) {
    var items = list(dateKey);
    var out = [];
    for (var i = 1; i < items.length; i++) {
      var prev = items[i - 1];
      var cur = items[i];
      out.push({
        from: prev.slot,
        to: cur.slot,
        countDelta: (Number(cur.count) || 0) - (Number(prev.count) || 0),
        totalDelta: (Number(cur.total) || 0) - (Number(prev.total) || 0),
        prev: prev,
        cur: cur
      });
    }
    return out;
  }

  /**
   * Проверка расписания. Вызывается при запуске и далее раз в минуту.
   * Пропущенный слот снимается сразу при открытии и помечается «снят позже».
   */
  function autoTick(now) {
    if (typeof DB === 'undefined' || !DB) return [];
    var ts = now || Date.now();
    var made = [];
    var key = dateKeyOf(ts);

    SLOTS.forEach(function (slot) {
      var at = slotTime(ts, slot);
      if (ts < at) return;                 // время ещё не пришло
      if (has(key, slot.key)) return;      // уже снят
      var late = ts - at > 10 * 60 * 1000; // снимаем сильно позже — так и помечаем
      made.push(store(buildCopy(at, slot.key, late, at)));
    });

    // Хвост прошлого дня: 23:30 легко пропустить, если кассу закрыли раньше.
    // До 03:00 добираем его, чтобы вчерашний вечер не остался без последнего слепка.
    var hour = new Date(ts).getHours();
    if (hour < 3) {
      var yesterday = startOf(ts) - 86400000;
      var yKey = dateKeyOf(yesterday);
      var hadEvening = copies().some(function (c) { return c && c.date === yKey; });
      if (hadEvening && !has(yKey, '23:30')) {
        made.push(store(buildCopy(yesterday, '23:30', true, slotTime(yesterday, { h: 23, m: 30 }))));
      }
    }
    return made;
  }

  function start() {
    if (timer) return;
    try { autoTick(); } catch (e) { /* слепок не должен мешать работе кассы */ }
    timer = setInterval(function () {
      try { autoTick(); } catch (e) { /* ignore */ }
    }, TICK_EVERY);
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  window.PosDayCopy = {
    SLOTS: SLOTS,
    capture: capture,
    build: buildCopy,
    list: list,
    last: last,
    lastAny: lastAny,
    compare: compare,
    has: has,
    autoTick: autoTick,
    start: start,
    stop: stop,
    slotTime: slotTime,
    dateKeyOf: dateKeyOf
  };
})();
