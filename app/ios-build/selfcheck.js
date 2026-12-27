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
      // Названия — в подробностях: владельцу нужно знать, ЧТО именно поправить,
      // иначе «2 товара без точки» ничего не говорит.
      out.push(warn('Данные', 'Товары без точки', list(freeProducts.map(function (p) { return p.name; })),
        'Без точки ' + freeProducts.length + ' ' + plural(freeProducts.length, 'товар', 'товара', 'товаров') +
        ' — назначьте точку в разделе «Товары» → карточка товара.'));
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

    // снимки чеков и товаров: они живут в оперативной памяти целиком,
    // поэтому при большом архиве фото ноутбуку не хватает памяти
    try {
      var photoCount = 0;
      var photoBytes = 0;
      [['sales', 'receipt'], ['products', 'photo'], ['users', 'photo']].forEach(function (pair) {
        (DB[pair[0]] || []).forEach(function (row) {
          var value = row && row[pair[1]];
          if (typeof value !== 'string' || !value.length) return;
          photoCount++;
          photoBytes += value.length;
        });
      });
      if (photoCount) {
        var photoDetail = photoCount + ' ' + plural(photoCount, 'снимок', 'снимка', 'снимков') +
          ' на ' + bytes(photoBytes) + ' в памяти';
        if (photoBytes > 150 * 1024 * 1024) {
          out.push(warn('Память', 'Очень много фотографий', photoDetail,
            'Фото чеков и товаров держатся в памяти целиком и могут переполнить её на слабом ноутбуке. Пришлите отчёт — подскажем, что убрать. Данные и суммы при этом не страдают.'));
        } else {
          out.push(ok('Память', 'Фотографий немного', photoDetail));
        }
      }
    } catch (e) { /* база ещё не готова */ }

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

  /* ---------------- выручка за сегодня: устройство против сервера ---------------- */

  /** Точки, которые вправе видеть пользователь: у продавца — только свои. */
  function allowedPoints(user) {
    if (!user || user.role !== 'seller') return null;
    return (user.pointIds && user.pointIds.length) ? user.pointIds.slice() : (user.pointId ? [user.pointId] : []);
  }

  /**
   * Выручка по точкам из локальных чеков. Считается ровно так же, как на
   * сервере: сумма и количество чеков. Тогда любая разница означает только
   * «что-то не доехало», а не разные формулы.
   */
  function localRevenue(from, to, user) {
    var out = {};
    var allowed = allowedPoints(user);
    rows('sales').forEach(function (sale) {
      if (!sale || !sale.createdAt) return;
      var at = Number(sale.createdAt) || 0;
      if (at < from || at >= to) return;
      if (allowed && allowed.indexOf(sale.pointId) === -1) return;
      var key = sale.pointId || 'none';
      var bucket = out[key];
      if (!bucket) bucket = out[key] = { pointId: sale.pointId || null, count: 0, total: 0, cash: 0, qr: 0, mixed: 0 };
      var total = Number(sale.total) || 0;
      bucket.count++;
      bucket.total += total;
      if (sale.payment === 'cash') bucket.cash += total;
      else if (sale.payment === 'qr') bucket.qr += total;
      else if (sale.payment === 'mixed') bucket.mixed += total;
    });
    return out;
  }

  function emptyBucket(pointId) {
    return { pointId: pointId || null, count: 0, total: 0, cash: 0, qr: 0, mixed: 0 };
  }

  function pointLabel(pointId) {
    if (!pointId) return 'Точка не указана';
    var name = '';
    try { name = pointName(pointId, ''); } catch (e) { name = ''; }
    return name || ('Неизвестная точка (' + pointId + ')');
  }

  function fmtNum(n) {
    try { return Math.round(Number(n) || 0).toLocaleString('ru-RU'); } catch (e) { return String(n); }
  }

  function fmtBig(n) {
    var value = Number(n) || 0;
    // только миллиарды пишем словом: «25 млрд» читается лучше, чем 25 000 000 000
    if (value >= 1e9) return (value / 1e9) + ' млрд';
    return fmtNum(value);
  }

  function fmtPercent(p) {
    var value = Number(p) || 0;
    if (value > 0 && value < 0.01) return 'меньше 0.01%';
    if (value < 1) return (Math.round(value * 100) / 100) + '%';
    return (Math.round(value * 10) / 10) + '%';
  }

  function money(n) {
    try { return fmtMoney(Math.round((Number(n) || 0) * 100) / 100); } catch (e) { return String(n); }
  }

  function cheks(n) {
    return n + ' ' + plural(n, 'чек', 'чека', 'чеков');
  }

  function bucketDetail(bucket) {
    var parts = [money(bucket.total) + ' · ' + cheks(bucket.count)];
    var pay = [];
    if (bucket.cash) pay.push('нал ' + money(bucket.cash));
    if (bucket.qr) pay.push('Kaspi ' + money(bucket.qr));
    if (bucket.mixed) pay.push('смеш. ' + money(bucket.mixed));
    if (pay.length) parts.push(pay.join(' · '));
    return parts.join(' · ');
  }

  /**
   * Сверка выручки за сегодня по каждой точке: что видит устройство и что
   * посчитал сервер. Ответ на «касса показывает одно, панель другое».
   */
  /**
   * «Вечернее окно»: главный вопрос админа в 18:00–03:00 — вижу ли я ВСЁ.
   *
   * Отвечаем тремя строками, каждая проверяемая:
   *   • копия дня: сколько чеков за сегодня на устройстве и сколько на сервере;
   *   • расход лимита базы (приблизительный, по данным воркера);
   *   • очередь отправки и время последней синхронизации.
   * Ничего не меняет и не чинит — только показывает состояние.
   */
  async function checkEvening(user) {
    var out = [];
    var api = window.POS_API;
    var dayFrom = startOfDay(new Date());
    var dayTo = dayFrom + 86400000;

    var mine = (DB.sales || []).filter(function (sale) {
      return sale && sale.createdAt >= dayFrom && sale.createdAt < dayTo;
    });
    var localCount = mine.length;
    var localSum = mine.reduce(function (sum, sale) { return sum + (Number(sale.total) || 0); }, 0);

    if (!api || !api.isServerConfigured || !api.isServerConfigured()) {
      out.push(warn('Вечернее окно', 'Копия дня только на этом устройстве',
        'Чеков за сегодня: ' + localCount + ' · ' + money(localSum),
        'Сервер не подключён — данные других точек не подтягиваются.'));
      return out;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      out.push(warn('Вечернее окно', 'Нет интернета — показываю локальную копию',
        'Чеков за сегодня: ' + localCount + ' · ' + money(localSum),
        'Проверьте связь: после подключения копия дня обновится сама.'));
      return out;
    }

    // 1. Полнота копии дня: сервер против устройства
    try {
      var data = await api.revenueRange(dayFrom, dayTo);
      var points = (data && data.points) || {};
      var allowed = allowedPoints(user);
      var serverCount = 0;
      var serverSum = 0;
      Object.keys(points).forEach(function (key) {
        var bucket = points[key] || {};
        var pointId = bucket.pointId || (key === 'none' ? null : key);
        if (allowed && pointId && allowed.indexOf(pointId) === -1) return;
        serverCount += Number(bucket.count) || 0;
        serverSum += Number(bucket.total) || 0;
      });
      var sameCount = serverCount === localCount;
      var sameMoney = Math.abs(serverSum - localSum) < 0.01;
      if (sameCount && sameMoney) {
        out.push(ok('Вечернее окно', 'Копия дня полная',
          'Чеков: ' + localCount + ' · ' + money(localSum) + ' — совпадает с сервером'));
      } else {
        var hint = serverCount > localCount
          ? 'На сервере больше — нажмите «Обновить данные», чтобы догрузить сегодняшние чеки.'
          : 'На устройстве больше — нажмите «Отправить сейчас», чтобы сервер получил всё.';
        out.push(warn('Вечернее окно', 'Копия дня неполная',
          'На устройстве: ' + localCount + ' чеков на ' + money(localSum) +
          '. На сервере: ' + serverCount + ' чеков на ' + money(serverSum) + '.', hint));
      }
    } catch (e) {
      out.push(warn('Вечернее окно', 'Полноту копии дня проверить не удалось',
        String((e && e.message) || e), 'Данные на устройстве целы — попробуйте позже.'));
    }

    // 2. Расход лимита базы. Тариф Workers Paid считает лимиты за месяц,
    // поэтому и показываем месяц: сколько израсходовано и какой запас.
    try {
      if (typeof api.budget === 'function') {
        var b = await api.budget();
        var reads = Number(b && b.reads) || 0;
        var writes = Number(b && b.writes) || 0;
        var limits = (b && b.limits) || {};
        var month = b && b.month;

        if (month && Number(limits.monthlyReads)) {
          var mLimit = Number(limits.monthlyReads) || 0;
          var mUsed = Number(month.reads) || 0;
          var mPercent = mLimit ? (mUsed / mLimit) * 100 : 0;
          var reserve = mUsed > 0 ? Math.floor(mLimit / mUsed) : 0;
          var reserveText = fmtNum(reserve);
          var detail = 'За месяц: ' + fmtNum(mUsed) + ' ' + plural(mUsed, 'строка', 'строки', 'строк') +
            ' из ' + fmtBig(mLimit) + ' (' + fmtPercent(mPercent) + ')' +
            ' · сегодня: ' + fmtNum(reads) + ' · записано сегодня: ' + fmtNum(writes) +
            (reserve ? ' · запас ~' + reserveText + '×' : '');
          if (mPercent >= 80) {
            out.push(bad('Вечернее окно', 'Месячный лимит базы почти исчерпан', detail,
              'До 1 числа работа идёт без облака: продажи пишутся на устройстве и уйдут сами.'));
          } else if (mPercent >= 50) {
            out.push(warn('Вечернее окно', 'Израсходована половина месячного лимита', detail,
              'Всё работает. Загляните в панель Cloudflare — там видно точный расход.'));
          } else {
            out.push(ok('Вечернее окно', 'Лимит базы (тариф Paid)', detail));
          }
        } else {
          // старый сервер: считаем по бесплатному суточному лимиту
          var dayLimit = Number(limits.freeDailyReads) || 5000000;
          var percent = dayLimit ? Math.round((reads / dayLimit) * 1000) / 10 : 0;
          var dayDetail = 'Прочитано строк: ' + reads.toLocaleString('ru-RU') +
            ' · записано: ' + writes.toLocaleString('ru-RU') +
            ' · ' + percent + '% дневного лимита';
          if (percent >= 80) {
            out.push(bad('Вечернее окно', 'Лимит базы почти исчерпан', dayDetail,
              'До сброса (05:00) работа идёт без облака: продажи пишутся на устройстве и уйдут сами.'));
          } else if (percent >= 50) {
            out.push(warn('Вечернее окно', 'Лимит базы израсходован наполовину', dayDetail,
              'Всё работает. Если к вечеру дойдёт до 80% — облако само перейдёт в экономный режим.'));
          } else {
            out.push(ok('Вечернее окно', 'Лимит базы', dayDetail + ' — запас есть'));
          }
        }
      }
    } catch (e) {
      out.push(warn('Вечернее окно', 'Расход лимита узнать не удалось',
        String((e && e.message) || e), 'На работу это не влияет.'));
    }

    // 3. Очередь отправки и свежесть
    var st = api.syncStatus ? api.syncStatus() : {};
    var pending = Number(st.pending) || 0;
    if (pending > 0) {
      out.push(warn('Вечернее окно', 'Не отправлено записей: ' + pending,
        'Они лежат на устройстве и уйдут автоматически',
        'Нажмите «Отправить сейчас», если нужно, чтобы сервер получил их немедленно.'));
    } else {
      out.push(ok('Вечернее окно', 'Очередь отправки пуста', 'Все записи уже на сервере'));
    }
    var lastSync = Number(st.lastSyncAt) || 0;
    out.push(lastSync
      ? ok('Вечернее окно', 'Последняя синхронизация', fmtDateTime(lastSync))
      : warn('Вечернее окно', 'Синхронизации ещё не было', 'Данные только на этом устройстве'));

    // 4. Слепки дня: 17:30 → 21:00 → 23:30. Вечером видно, что цифры только растут.
    out = out.concat(dayCopyItems());

    return out;
  }

  /**
   * Слепки дня. Ничего не считает по-новому: берёт то, что устройство
   * запомнило в 17:30 / 21:00 / 23:30, и сравнивает между собой.
   * Уменьшение числа чеков — единственный тревожный признак: значит,
   * чек исчез (удалили или потеряли).
   */
  function dayCopyItems() {
    var copies = window.PosDayCopy;
    if (!copies || typeof copies.list !== 'function') return [];
    var out = [];
    var today = copies.dateKeyOf ? copies.dateKeyOf(Date.now()) : '';
    var items = copies.list(today) || [];
    var now = Date.now();
    var slots = (copies.SLOTS || []);

    var shown = 0;
    (slots.length ? slots : [{ key: '17:30', h: 17, m: 30 }, { key: '21:00', h: 21, m: 0 }, { key: '23:30', h: 23, m: 30 }])
      .forEach(function (slot) {
        var due = copies.slotTime(now, slot);
        var copy = items.filter(function (c) { return c && c.slot === slot.key; })[0];
        if (copy) {
          shown++;
          out.push(ok('Вечернее окно', 'Копия дня ' + slot.key,
            'Чеков: ' + (Number(copy.count) || 0) + ' · ' + money(Number(copy.total) || 0) +
            (copy.late ? ' · снята позже, в ' + fmtTime(copy.at) : '')));
          return;
        }
        if (now < due) return;   // время ещё не пришло — не тревожим
        out.push(warn('Вечернее окно', 'Копия дня ' + slot.key + ' не снята',
          'Приложение было закрыто в это время',
          'Слепок снимется при следующем открытии — данные на устройстве целы.'));
      });

    // Сравнение слепков: чеки не должны исчезать
    var diffs = typeof copies.compare === 'function' ? copies.compare(today) : [];
    if (items.length >= 2) {
      var lost = diffs.filter(function (d) { return d.countDelta < 0; });
      if (lost.length) {
        var first = lost[0];
        out.push(bad('Вечернее окно', 'Пропаж нет — не сходится',
          'В ' + first.from + ' было ' + (Number(first.prev.count) || 0) + ' чеков, в ' + first.to +
          ' стало ' + (Number(first.cur.count) || 0),
          'Посмотрите «Изменения»: чек могли удалить. Если удаления не было — нажмите «Обновить данные».'));
      } else {
        var grow = diffs[diffs.length - 1];
        out.push(ok('Вечернее окно', 'Пропаж нет — чеки только добавляются',
          grow ? (grow.from + ' → ' + grow.to + ': +' + grow.countDelta + ' чеков' +
            (grow.totalDelta ? ', +' + money(grow.totalDelta) : '')) : 'слепки совпадают'));
      }
    } else if (items.length === 1) {
      out.push(ok('Вечернее окно', 'Копия дня снята', 'Сравнение появится после следующего слепка (' + shown + ' из ' + slots.length + ')'));
    }
    return out;
  }

  /**
   * «Ночная копия»: есть ли свежая точка возврата.
   * Ничего не восстанавливает и не удаляет — только показывает.
   */
  function checkBackups() {
    var mod = window.PosBackup;
    if (!mod || typeof mod.list !== 'function') return [];
    if (typeof mod.supported === 'function' && !mod.supported()) {
      return [warn('Ночная копия', 'Копии недоступны на этом устройстве',
        'Хранилище устройства не поддерживается',
        'Данные сохраняются в браузере — держите открытой вкладку и скачивайте копию из «Настроек».')];
    }
    var items = mod.list() || [];
    if (!items.length) {
      return [warn('Ночная копия', 'Ночной копии ещё нет',
        'Первая копия снимется в 03:10',
        'Можно снять прямо сейчас — кнопка «Ночные копии» на этой странице.')];
    }
    var last = items[0];
    var size = Number(last.bytes) || 0;
    var sizeText = size >= 1024 * 1024 ? (size / (1024 * 1024)).toFixed(1) + ' МБ' : Math.max(1, Math.round(size / 1024)) + ' КБ';
    var detail = (last.id || '') + ' в ' + fmtTime(last.at) +
      ' · чеков: ' + (Number(last.sales) || 0) +
      ' · точек: ' + (Number(last.points) || 0) +
      ' · ' + sizeText;
    var ageDays = Math.floor((Date.now() - (Number(last.at) || 0)) / 86400000);
    if (ageDays >= 3) {
      return [warn('Ночная копия', 'Ночная копия устарела',
        detail + ' · последняя ' + ageDays + ' дн. назад',
        'Откройте приложение после 03:10 или снимите копию вручную — кнопка «Ночные копии».')];
    }
    return [ok('Ночная копия', 'Ночная копия на месте', detail +
      (last.late ? ' · снята позже' : '') + ' · всего: ' + items.length)];
  }

  function checkRevenue(user) {
    var api = window.POS_API;
    if (!api || typeof api.revenueRange !== 'function') {
      return Promise.resolve([warn('Выручка', 'Сверка выручки недоступна', 'Модуль связи не загрузился',
        'Перезапустите приложение — на работу кассы это не влияет.')]);
    }
    if (!api.isServerConfigured || !api.isServerConfigured()) {
      return Promise.resolve([warn('Выручка', 'Сверка выручки недоступна', 'Сервер не подключён',
        'Сравнивать не с чем: данные живут только на этом устройстве.')]);
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.resolve([warn('Выручка', 'Сверка выручки недоступна', 'Нет интернета',
        'Цифры на устройстве не пострадали, сверка получится после связи.')]);
    }

    var from = startOfDay(new Date());
    var to = from + 86400000;
    return api.revenueRange(from, to).then(function (data) {
      var remote = (data && data.points) || {};
      // Продавцу сервер и так отдаёт только его точки, но лишний раз не
      // показываем чужое даже если сервер старый: считаем по своим точкам.
      var allowed = allowedPoints(user);
      if (allowed) {
        var filtered = {};
        Object.keys(remote).forEach(function (key) {
          var pointId = (remote[key] && remote[key].pointId) || (key === 'none' ? null : key);
          if (pointId && allowed.indexOf(pointId) !== -1) filtered[key] = remote[key];
        });
        remote = filtered;
      }
      var local = localRevenue(from, to, user);
      var keys = {};
      Object.keys(remote).forEach(function (k) { keys[k] = 1; });
      Object.keys(local).forEach(function (k) { keys[k] = 1; });

      var out = [];
      var mismatches = 0;
      var compared = 0;
      var localSum = 0;
      var remoteSum = 0;
      var localCount = 0;
      var remoteCount = 0;

      Object.keys(keys).sort().forEach(function (key) {
        var l = local[key] || emptyBucket(key === 'none' ? null : key);
        var r = remote[key] || emptyBucket(key === 'none' ? null : key);
        if (!l.count && !r.count) return;
        compared++;
        localSum += l.total;
        remoteSum += r.total;
        localCount += l.count;
        remoteCount += r.count;

        var sameMoney = Math.abs(l.total - r.total) < 0.01;
        var sameCount = l.count === r.count;
        var sameMethods = Math.abs(l.cash - r.cash) < 0.01 && Math.abs(l.qr - r.qr) < 0.01;
        var label = pointLabel(l.pointId || r.pointId);

        if (sameMoney && sameCount && sameMethods) {
          out.push(ok('Выручка', label + ': совпадает', 'Устройство и сервер — ' + bucketDetail(l)));
          return;
        }

        mismatches++;
        var diff = Math.round((l.total - r.total) * 100) / 100;
        var detail = 'устройство: ' + bucketDetail(l) + ' · сервер: ' + bucketDetail(r) +
          (Math.abs(diff) >= 0.01 ? ' · разница ' + money(Math.abs(diff)) : '');
        var hint;
        if (!sameMoney && l.total < r.total) {
          hint = 'На сервере есть чеки, которых нет на устройстве: нажмите «Обновить данные» — цифры выровняются.';
        } else if (!sameMoney && l.total > r.total) {
          hint = 'Часть чеков ещё не ушла на сервер: нажмите «Отправить сейчас». В очереди — см. раздел «Отправка».';
        } else if (!sameCount) {
          hint = 'Сумма сходится, а число чеков нет: похоже, на одной из сторон остался старый вариант чека. Обновите данные, затем отправьте свои.';
        } else {
          hint = 'Суммы сходятся, а способ оплаты нет: чек правили. Посмотрите «Изменения» — там видно, что и когда меняли.';
        }
        out.push(warn('Выручка', label + ': расходится', detail, hint));
      });

      if (!compared) {
        out.push(ok('Выручка', 'За сегодня чеков ещё нет', 'И на устройстве, и на сервере — по нулям'));
      } else if (mismatches) {
        var diffSum = Math.round((localSum - remoteSum) * 100) / 100;
        out.push(warn('Выручка', 'Расходятся ' + mismatches + ' ' + plural(mismatches, 'точка', 'точки', 'точек'),
          'Устройство: ' + money(localSum) + ' · ' + cheks(localCount) +
          ' · сервер: ' + money(remoteSum) + ' · ' + cheks(remoteCount) +
          ' · разница ' + money(Math.abs(diffSum)),
          diffSum < 0 ? 'Данные с сервера свежее — нажмите «Обновить данные».' : 'Есть неотправленные чеки — нажмите «Отправить сейчас».'));
      } else {
        out.push(ok('Выручка', 'Выручка за сегодня сходится',
          'Устройство и сервер: ' + money(localSum) + ' · ' + cheks(localCount) + ' на ' + compared + ' ' +
          plural(compared, 'точке', 'точках'), 'Если касса с панелью всё равно расходятся — смотрите «Изменения»: там правки и отмены.'));
      }

      out.push(ok('Выручка', 'Как считается', 'Только по чекам за сегодня, без правок и отмен — одинаково на устройстве и на сервере'));
      return out;
    }).catch(function (err) {
      var message = err && err.message ? err.message : 'Сервер не ответил';
      return [warn('Выручка', 'Сверка выручки не удалась', message,
        /лимит|quota/i.test(message)
          ? 'Дневной лимит базы — сверка получится после его сброса. Чеки при этом отправляются.'
          : 'Проверьте интернет и повторите. Цифры на устройстве не пострадали.')];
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

  /**
   * Каталог: у товара нет категории или точки.
   *
   * Такой товар молча выпадает из кассы («Не назначен»), а владелец ищет причину
   * в складе. Показываем списком: видно, что именно поправить в карточке товара.
   */
  function checkCatalog() {
    var out = [];
    var products = rows('products');
    if (!products.length) return [ok('Данные', 'Каталог пуст', 'Товаров пока нет')];
    var cats = rows('categories');
    var points = rows('points');
    var noCat = products.filter(function (p) {
      return !p.categoryId || !cats.some(function (c) { return c.id === p.categoryId; });
    });
    var deadPoint = products.filter(function (p) {
      return (p.pointIds || []).some(function (id) { return !points.some(function (pt) { return pt.id === id; }); });
    });
    out.push(noCat.length
      ? warn('Данные', 'Товары без категории: ' + noCat.length,
          'Без категории: ' + list(noCat.map(function (p) { return p.name; })),
          'Откройте «Товары» → карточка товара → выберите категорию и сохраните.')
      : ok('Данные', 'У всех товаров есть категория'));
    if (deadPoint.length) {
      out.push(warn('Данные', 'Товары привязаны к удалённым точкам: ' + deadPoint.length,
        list(deadPoint.map(function (p) { return p.name; })),
        'Откройте карточку товара и назначьте действующие точки.'));
    }
    return out;
  }

  function run(user) {
    var items = [];
    try { items = items.concat(checkIntegrity()); } catch (e) { items.push(bad('Данные', 'Проверка данных не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkStorage()); } catch (e) { items.push(warn('Сохранение', 'Проверка хранилища не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkSync(user)); } catch (e) { items.push(warn('Отправка', 'Проверка связи не выполнена', String(e && e.message || e))); }
    try { items = items.concat(checkCatalog()); } catch (e) { items.push(warn('Данные', 'Проверка каталога не выполнена', String(e && e.message || e))); }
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
    checkRevenue: checkRevenue,
    checkEvening: checkEvening,
    checkBackups: checkBackups,
    localRevenue: localRevenue,
    summarize: summarize,
    reportText: reportText
  };
})();
