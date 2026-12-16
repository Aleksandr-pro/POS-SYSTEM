/* ============================================================
   POS Контроль — самопроверка
   ------------------------------------------------------------
   Один экран, который отвечает на вопросы, из-за которых обычно
   пишут в поддержку:

     «не отправляется»  → раздел «Отправка»: что в очереди и почему;
     «не показывает»    → «Данные» и «Сохранение»: что есть на устройстве;
     «не сходится»       → сверка количества записей с сервером.

   Всё считается по локальной базе и статусу синхронизации, без
   обращений к серверу (кроме отдельной сверки по кнопке).
   ============================================================ */
(function () {
  'use strict';

  var MAX_ITEMS_PER_CHECK = 3;

  var COLLECTIONS = [
    ['users', 'пользователи'],
    ['points', 'точки'],
    ['products', 'товары'],
    ['sales', 'продажи'],
    ['saleChanges', 'изменения продаж'],
    ['expenses', 'расходы'],
    ['supplies', 'поставки'],
    ['stock', 'склад'],
    ['time', 'смены'],
    ['categories', 'категории']
  ];

  function item(level, group, title, detail, hint) {
    return { level: level, group: group, title: title, detail: detail || '', hint: hint || '' };
  }

  function ok(group, title, detail, hint) { return item('ok', group, title, detail, hint); }
  function warn(group, title, detail, hint) { return item('warn', group, title, detail, hint); }
  function bad(group, title, detail, hint) { return item('error', group, title, detail, hint); }

  function list(names) {
    if (!names.length) return '';
    var head = names.slice(0, MAX_ITEMS_PER_CHECK).join(', ');
    return names.length > MAX_ITEMS_PER_CHECK ? head + ' и ещё ' + (names.length - MAX_ITEMS_PER_CHECK) : head;
  }

  function rows(name) {
    return DB && Array.isArray(DB[name]) ? DB[name] : [];
  }

  function plural(n, one, few, many) {
    var a = Math.abs(n) % 100;
    var b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function days(n) {
    return Math.max(0, Math.round(n));
  }

  function fmtStamp(ts) {
    if (!ts) return 'ещё не было';
    try { return fmtDateTime(ts); } catch (e) { return String(ts); }
  }

  function fmtAgo(ts) {
    if (!ts) return 'никогда';
    var diff = Date.now() - ts;
    if (diff < 90000) return 'только что';
    if (diff < 3600000) return Math.round(diff / 60000) + ' мин назад';
    if (diff < 86400000) return Math.round(diff / 3600000) + ' ч назад';
    return fmtDate(ts) + ' ' + fmtTime(ts);
  }

  function bytes(n) {
    if (n > 1048576) return (n / 1048576).toFixed(1) + ' МБ';
    if (n > 1024) return Math.round(n / 1024) + ' КБ';
    return n + ' Б';
  }

  /* ---------------- данные ---------------- */

  function checkIntegrity() {
    var out = [];
    var allSales = rows('sales');
    var allUsers = rows('users');
    var allProducts = rows('products');
    var allPoints = rows('points');

    // 1. дубли и записи без идентификатора
    var dupIds = [];
    var noId = [];
    COLLECTIONS.forEach(function (pair) {
      var seen = Object.create(null);
      rows(pair[0]).forEach(function (row) {
        if (!row || !row.id) { noId.push(pair[1]); return; }
        if (seen[row.id]) dupIds.push(pair[1] + ' «' + row.id + '»');
        seen[row.id] = true;
      });
    });
    if (dupIds.length) {
      out.push(bad('Данные', 'Повторяющиеся записи', 'Дублируются: ' + list(dupIds),
        'Это может быть двойная отправка. Пришлите отчёт разработчику — исправим точечно, ничего не удаляя.'));
    } else if (noId.length) {
      out.push(warn('Данные', 'Записи без идентификатора', list(noId),
        'Такие записи могут не отправиться на сервер. Пришлите отчёт разработчику.'));
    } else {
      out.push(ok('Данные', 'Записи целы', 'Ни дублей, ни записей без идентификатора'));
    }

    // 2. продажи без точки/продавца — они не попадут в отчёты точек
    var noPoint = allSales.filter(function (s) { return s && !s.pointId; });
    var noUser = allSales.filter(function (s) { return s && !s.userId; });
    if (noPoint.length) {
      out.push(warn('Данные', 'Продажи без точки', noPoint.length + ' ' + plural(noPoint.length, 'чек', 'чека', 'чеков') +
        ' не попадут в отчёты точек', 'Такое бывает у старых записей. Данные не трогаем — только показываем.'));
    } else {
      out.push(ok('Данные', 'У всех продаж есть точка', allSales.length + ' ' + plural(allSales.length, 'чек', 'чека', 'чеков')));
    }
    if (noUser.length) {
      out.push(warn('Данные', 'Продажи без продавца', noUser.length + ' ' + plural(noUser.length, 'чек', 'чека', 'чеков'),
        'Не видно, кто продал. Пришлите отчёт, если такие появились сейчас.'));
    }

    // 3. суммы
    var badSum = allSales.filter(function (s) { return s && !(Number(s.total) > 0); });
    if (badSum.length) {
      out.push(warn('Данные', 'Чеки с нулевой суммой', badSum.length + ' ' + plural(badSum.length, 'чек', 'чека', 'чеков'),
        'Возможно, это возврат или отмена. На итоги такие чеки не влияют.'));
    } else {
      out.push(ok('Данные', 'Суммы чеков в порядке', 'Все чеки с положительной суммой'));
    }

    // 4. двойная отправка: один номер чека, одна точка, одинаковая сумма, рядом по времени
    var suspects = [];
    var byKey = Object.create(null);
    allSales.forEach(function (s) {
      if (!s || !s.code) return;
      var key = String(s.code) + '|' + (s.pointId || '') + '|' + Math.round(Number(s.total) || 0);
      byKey[key] = byKey[key] || [];
      byKey[key].push(s);
    });
    Object.keys(byKey).forEach(function (key) {
      var group = byKey[key];
      if (group.length < 2) return;
      group.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
      for (var i = 1; i < group.length; i++) {
        if (Math.abs((group[i].createdAt || 0) - (group[i - 1].createdAt || 0)) < 5 * 60000) {
          suspects.push('#' + group[i].code + ' от ' + fmtDate(group[i].createdAt));
          break;
        }
      }
    });
    if (suspects.length) {
      out.push(warn('Данные', 'Похоже на двойной чек', list(suspects),
        'Один номер, сумма и время рядом. Проверьте в «Изменениях»: если это правда дубль — отмените лишний чек кнопкой, данные останутся в журнале.'));
    }

    // 5. привязки
    var freeProducts = allProducts.filter(function (p) { return p && (!p.pointIds || !p.pointIds.length); });
    if (freeProducts.length) {
      out.push(warn('Данные', 'Товары без точки', freeProducts.length + ' ' + plural(freeProducts.length, 'товар', 'товара', 'товаров') +
        ' не виден продавцам', 'Привяжите товар к точке в разделе «Товары»: ' + list(freeProducts.map(function (p) { return p.name; }))));
    } else {
      out.push(ok('Данные', 'Все товары привязаны к точкам', allProducts.length + ' ' + plural(allProducts.length, 'товар', 'товара', 'товаров')));
    }
    var freeSellers = allUsers.filter(function (u) { return u && u.role === 'seller' && !(u.pointIds && u.pointIds.length); });
    if (freeSellers.length) {
      out.push(warn('Данные', 'Продавцы без точки', list(freeSellers.map(function (u) { return u.fullName || u.username; })) +
        ' — у них не будет ни товаров, ни кассы', 'Назначьте точку в «Настройках» → «Пользователи».'));
    }

    // 6. остатки
    var negative = rows('stock').filter(function (r) { return r && Number(r.qty) < 0; });
    if (negative.length) {
      out.push(warn('Данные', 'Отрицательные остатки', negative.length + ' ' + plural(negative.length, 'позиция', 'позиции', 'позиций'),
        'Остатки мы не выравниваем автоматически — иначе цифры разойдутся с фактом. Исправляется поставкой.'));
    } else {
      out.push(ok('Данные', 'Остатки без минуса', rows('stock').length + ' ' + plural(rows('stock').length, 'позиция', 'позиции', 'позиций') + ' на складе'));
    }

    // 7. глубина истории — старое не удаляется
    var oldestSale = allSales.reduce(function (min, s) {
      if (!s || !s.createdAt) return min;
      return (!min || s.createdAt < min) ? s.createdAt : min;
    }, 0);
    var oldestExpense = rows('expenses').reduce(function (min, e) {
      if (!e || !e.createdAt) return min;
      return (!min || e.createdAt < min) ? e.createdAt : min;
    }, 0);
    var pruned = allSales.filter(function (s) { return s && (s.receiptPruned || s.photoPruned); }).length;
    out.push(ok('Данные', 'История хранится полностью',
      'Продаж: ' + allSales.length + ' (с ' + (oldestSale ? fmtDate(oldestSale) : '—') + ', ' +
      (oldestSale ? days((Date.now() - oldestSale) / 86400000) : 0) + ' дн. истории)' +
      ' · расходов: ' + rows('expenses').length + (oldestExpense ? ' (с ' + fmtDate(oldestExpense) + ')' : '') +
      ' · точек: ' + allPoints.length,
      'Старые чеки и расходы больше не удаляются по сроку.'));
    if (pruned) {
      out.push(warn('Данные', 'У части чеков нет фото', pruned + ' ' + plural(pruned, 'чек', 'чека', 'чеков') +
        ' без снимка (освобождали место на старых версиях)', 'Суммы и позиции таких чеков на месте — потеряны только фотографии.'));
    }
    return out;
  }

  /* ---------------- сохранение на устройстве ---------------- */

  function checkStorage() {
    var out = [];

    if (typeof LAST_SAVE_ERROR === 'number' && LAST_SAVE_ERROR && Date.now() - LAST_SAVE_ERROR < 5 * 60000) {
      out.push(bad('Сохранение', 'Данные не записываются на устройство',
        'Последняя ошибка записи: ' + fmtAgo(LAST_SAVE_ERROR),
        'Сделайте резервную копию в «Настройках» и пришлите отчёт. Продажи при этом уходят на сервер.'));
    } else if (DB && DB.savedAt) {
      out.push(ok('Сохранение', 'Данные сохранены на устройстве', 'Последняя запись: ' + fmtAgo(DB.savedAt)));
    } else {
      out.push(warn('Сохранение', 'Нет отметки о сохранении', 'База ещё не записывалась на диск',
        'Откройте любой раздел и вернитесь сюда.'));
    }

    // размер локальной копии
    try {
      var raw = localStorage.getItem(APP_CONFIG.storageKey) || '';
      var share = raw.length / (5 * 1024 * 1024);
      var detail = 'Занято ' + bytes(raw.length) + ' из примерно 5 МБ (' + Math.round(share * 100) + '%)';
      if (share > 0.8) out.push(warn('Сохранение', 'Место на устройстве почти закончилось', detail,
        'Сделайте резервную копию и удалите старые фото товаров — продажи и суммы останутся.'));
      else out.push(ok('Сохранение', 'Место на устройстве есть', detail));
    } catch (e) { /* браузер не даёт прочитать */ }

    // резервная копия в IndexedDB
    var mirrorOk = typeof mirrorSupported === 'function' && mirrorSupported();
    if (!mirrorOk) {
      out.push(warn('Сохранение', 'Резервное хранилище недоступно',
        'Браузер не даёт доступ к IndexedDB (приватный режим или старый WebView)',
        'Данные всё равно отправляются на сервер. Для надёжности входа используйте обычный режим браузера.'));
    } else if (typeof MIRROR_ERROR_AT === 'number' && MIRROR_ERROR_AT > (MIRROR_SAVED_AT || 0)) {
      out.push(warn('Сохранение', 'Резервная копия не записалась', 'Ошибка: ' + fmtAgo(MIRROR_ERROR_AT),
        'Обычно помогает перезапуск приложения. Данные на месте, копия обновится сама.'));
    } else {
      out.push(ok('Сохранение', 'Резервная копия на устройстве',
        MIRROR_SAVED_AT ? 'Обновлена ' + fmtAgo(MIRROR_SAVED_AT) : 'Создастся при следующем сохранении',
        'Если хранилище браузера очистят или переполнят, база восстановится из этой копии.'));
    }

    if (typeof BROKEN_COPY_AT === 'number' && BROKEN_COPY_AT) {
      out.push(warn('Сохранение', 'Найдена испорченная копия базы',
        'Отложена ' + fmtAgo(BROKEN_COPY_AT) + ', не удалена',
        'Приложение работает на резервной копии. Пришлите отчёт — попробуем вытащить данные из испорченной.'));
    }

    // откуда взята база при запуске
    if (typeof DB_SOURCE === 'string' && DB_SOURCE === 'mirror') {
      out.push(ok('Сохранение', 'База восстановлена из резервной копии', 'Источник: резерв устройства'));
    }
    return out;
  }

  /* ---------------- отправка ---------------- */

  function checkSync(user) {
    var out = [];
    var api = window.POS_API;
    if (!api || typeof api.syncStatus !== 'function') {
      out.push(warn('Отправка', 'Синхронизация недоступна', 'Модуль связи не загрузился',
        'Перезапустите приложение. Работа на точке при этом не останавливается.'));
      return out;
    }
    var st = api.syncStatus();

    if (!st.configured) {
      out.push(bad('Отправка', 'Сервер не подключён', 'Адрес или ключ доступа не заданы',
        'Без сервера данные живут только на этом устройстве. Откройте «Настройки» → «Сервер».'));
      return out;
    }

    var pending = Number(st.pending) || 0;
    var details = {};
    try { details = api.pendingDetails ? api.pendingDetails() : {}; } catch (e) { details = {}; }
    var parts = Object.keys(details).map(function (k) { return k + ': ' + details[k]; }).join(', ');

    if (pending === 0) {
      out.push(ok('Отправка', 'Всё отправлено', 'Очередь пуста'));
    } else if (!st.online) {
      out.push(warn('Отправка', 'Нет интернета', pending + ' ' + plural(pending, 'запись ждёт', 'записи ждут', 'записей ждут') + ' отправки' +
        (parts ? ' (' + parts + ')' : ''),
        'Ничего делать не нужно: как только появится связь, всё уйдёт само. Продажи на устройстве сохранены.'));
    } else if (st.quotaPaused) {
      out.push(warn('Отправка', 'Сервер на дневном лимите', pending + ' ' + plural(pending, 'запись', 'записи', 'записей') +
        ' уйдут после ' + fmtTime(st.quotaUntil) + (parts ? ' (' + parts + ')' : ''),
        'Это ограничение бесплатного тарифа базы, оно снимается само. Данные не теряются.'));
    } else {
      out.push(warn('Отправка', 'Есть неотправленное', pending + ' ' + plural(pending, 'запись', 'записи', 'записей') +
        ' в очереди' + (parts ? ' (' + parts + ')' : ''),
        'Нажмите «Отправить сейчас». Если не помогает — пришлите отчёт.'));
    }

    var lastAt = Number(st.lastSyncAt) || Number(st.lastSync) || 0;
    if (!lastAt) {
      out.push(warn('Отправка', 'Синхронизации ещё не было', 'Устройство ни разу не обменивалось данными с сервером'));
    } else if (Date.now() - lastAt > 6 * 3600000) {
      out.push(warn('Отправка', 'Давно не синхронизировались', 'Последний обмен: ' + fmtAgo(lastAt),
        'Проверьте интернет и нажмите «Обновить данные».'));
    } else {
      out.push(ok('Отправка', 'Связь с сервером работает', 'Последний обмен: ' + fmtAgo(lastAt)));
    }

    if (st.error) {
      out.push(warn('Отправка', 'Последняя попытка не удалась', String(st.error),
        /сессия|войд|401/i.test(String(st.error))
          ? 'Выйдите и войдите заново — сессия сервера истекла.'
          : 'Проверьте интернет. Данные сохранены и отправятся позже.'));
    }

    var readRows = Number(st.readRows) || 0;
    var readLimit = Number(st.readLimit) || 0;
    if (readLimit && readRows / readLimit > 0.8) {
      out.push(warn('Отправка', 'Много чтений за сутки', readRows + ' из ' + readLimit,
        'Автообновление притормозит до утра — это защита от дневного лимита. Продажи при этом отправляются.'));
    }
    return out;
  }

  /**
   * Проверка роли: продавец без точки видит пустую кассу и обычно пишет
   * «ничего не показывает». Ответ должен быть на экране, а не в переписке.
   */
  function checkRole(user) {
    var out = [];
    if (!user) return out;
    if (user.role !== 'seller') return out;
    var points = (user.pointIds && user.pointIds.length) ? user.pointIds : (user.pointId ? [user.pointId] : []);
    if (!points.length) {
      out.push(bad('Данные', 'Точка не назначена', 'Продавцу не назначена точка продаж',
        'Напишите администратору: он назначит точку в «Настройках» → «Пользователи». До этого касса и склад пустые.'));
    } else {
      out.push(ok('Данные', 'Точка назначена', points.map(function (id) { return pointName(id); }).join(', ')));
    }
    return out;
  }

  /* ---------------- приложение ---------------- */

  function checkApp() {
    var out = [];
    out.push(ok('Приложение', 'Версия', 'POS Контроль ' + APP_CONFIG.version + (window.POS_API && window.POS_API.platformName ? ' · ' + window.POS_API.platformName() : '')));

    if (window.PosSafety) {
      var errors = window.PosSafety.recent(24);
      if (errors.length) {
        var last = errors[errors.length - 1];
        out.push(warn('Приложение', 'Были сбои за сутки', errors.length + ' ' + plural(errors.length, 'ошибка', 'ошибки', 'ошибок') +
          '. Последняя: ' + last.message, 'Скачайте отчёт и покажите разработчику — по нему видно, где именно сломалось.'));
      } else {
        out.push(ok('Приложение', 'Сбоев не было', 'За последние сутки ошибок нет'));
      }
    }
    return out;
  }

  /* ---------------- сверка с сервером ---------------- */

  /**
   * Сравнивает количество записей на сервере и на устройстве.
   * Отвечает на вопрос «почему у меня не те цифры»: чего не хватает
   * локально (надо обновить) и что ещё не улетело (надо отправить).
   */
  function checkServer() {
    var api = window.POS_API;
    if (!api || !api.isServerConfigured || !api.isServerConfigured()) {
      return Promise.resolve([warn('Сервер', 'Сверка недоступна', 'Сервер не подключён')]);
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.resolve([warn('Сервер', 'Сверка недоступна', 'Нет интернета')]);
    }
    return api.apiRequest('/api/stats', { timeout: 15000 }).then(function (data) {
      var server = (data && data.collections) || {};
      var out = [];
      var diffs = [];
      var ahead = [];
      COLLECTIONS.forEach(function (pair) {
        var name = pair[0];
        var remote = server[name] ? Number(server[name].count) || 0 : 0;
        var local = rows(name).length;
        if (name === 'stock') return;         // склад у каждого свой и меняется от продаж
        if (local < remote) diffs.push(pair[1] + ' −' + (remote - local));
        else if (local > remote) ahead.push(pair[1] + ' +' + (local - remote));
      });
      if (!diffs.length && !ahead.length) {
        out.push(ok('Сервер', 'Сходится с сервером', 'Количество записей одинаковое: обновлять нечего'));
      }
      if (diffs.length) {
        out.push(warn('Сервер', 'На сервере есть новее', 'Не хватает: ' + diffs.join(', '),
          'Нажмите «Обновить данные» — устройство догонит сервер.'));
      }
      if (ahead.length) {
        out.push(warn('Сервер', 'На устройстве есть неотправленное', 'Лишнее локально: ' + ahead.join(', '),
          'Нажмите «Отправить сейчас». Если не помогает — пришлите отчёт.'));
      }
      out.push(ok('Сервер', 'Записей на сервере', Object.keys(server).map(function (k) {
        return (k === 'stock' ? 'склад' : k) + ': ' + server[k].count;
      }).join(' · ')));
      return out;
    }).catch(function (err) {
      var message = err && err.message ? err.message : 'Сервер не ответил';
      return [warn('Сервер', 'Сверка не удалась', message,
        /лимит|quota/i.test(message)
          ? 'Сервер на дневном лимите базы — сверка получится после сброса лимита.'
          : 'Проверьте интернет и повторите. Данные на устройстве не пострадали.')];
    });
  }

  /* ---------------- сборка результата ---------------- */

  function summarize(items) {
    var out = { ok: 0, warn: 0, error: 0, level: 'ok' };
    items.forEach(function (it) {
      if (it.level === 'error') out.error++;
      else if (it.level === 'warn') out.warn++;
      else out.ok++;
    });
    out.total = items.length;
    out.level = out.error ? 'error' : (out.warn ? 'warn' : 'ok');
    return out;
  }

  function run(user) {
    var items = [];
    try { items = items.concat(checkIntegrity()); } catch (e) { items.push(bad('Данные', 'Проверка данных не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkStorage()); } catch (e) { items.push(warn('Сохранение', 'Проверка хранилища не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkSync(user)); } catch (e) { items.push(warn('Отправка', 'Проверка связи не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkRole(user)); } catch (e) { items.push(warn('Данные', 'Проверка роли не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkApp()); } catch (e) { items.push(warn('Приложение', 'Проверка приложения не выполнена', String(e && e.message || e))); }
    return { at: Date.now(), version: APP_CONFIG.version, items: items, summary: summarize(items) };
  }

  var LEVEL_MARK = { ok: 'OK', warn: 'ВНИМАНИЕ', error: 'ОШИБКА' };

  /** Текст отчёта: его можно скопировать и отправить разработчику. */
  function reportText(result, user) {
    result = result || run(user);
    var lines = [];
    lines.push('POS Контроль — отчёт самопроверки');
    lines.push('Когда: ' + fmtDateTime(result.at));
    lines.push('Версия: ' + result.version);
    if (window.POS_API && window.POS_API.platformName) lines.push('Устройство: ' + window.POS_API.platformName());
    if (user) lines.push('Пользователь: ' + (user.fullName || user.username) + ' (' + roleLabel(user.role) + ')');
    lines.push('Итог: проверок ' + result.summary.total + ', замечаний ' + result.summary.warn + ', ошибок ' + result.summary.error);
    lines.push('');
    result.items.forEach(function (it) {
      lines.push(LEVEL_MARK[it.level] + ' · ' + it.group + ' · ' + it.title);
      if (it.detail) lines.push('    ' + it.detail);
      if (it.hint) lines.push('    → ' + it.hint);
    });
    try {
      var st = window.POS_API && window.POS_API.syncStatus ? window.POS_API.syncStatus() : null;
      if (st) {
        lines.push('');
        lines.push('Связь: очередь ' + st.pending + ', последний обмен ' + fmtStamp(st.lastSyncAt || st.lastSync) +
          ', ошибка: ' + (st.error || 'нет') + ', лимит чтений ' + st.readRows + '/' + st.readLimit);
      }
      var errs = window.PosSafety ? window.PosSafety.recent(24) : [];
      if (errs.length) {
        lines.push('');
        lines.push('Сбои за сутки:');
        errs.slice(-8).forEach(function (e) {
          lines.push('  ' + fmtDateTime(e.at) + ' · ' + e.kind + ' · ' + e.message + (e.page ? ' · экран ' + e.page : '') + (e.version ? ' · v' + e.version : ''));
        });
      }
    } catch (e) { /* отчёт всё равно отдадим */ }
    return lines.join('\n');
  }

  window.PosSelfCheck = {
    run: run,
    checkServer: checkServer,
    summarize: summarize,
    reportText: reportText
  };
})();
