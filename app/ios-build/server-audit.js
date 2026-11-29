/* ============================================================
   POS Контроль — аудит сервера: дубли сотрудников и чистка
   ------------------------------------------------------------
   Работает через обычный API (bootstrap / sync), поэтому не
   требует доступа к панели Cloudflare.

   Правила чистки — только безопасные:
   1. Удаляются лишь записи с ТЕМ ЖЕ логином (посимвольно).
      Похожие логины (регистр, пробелы) — только в отчёт.
   2. Запись, на которую ссылаются продажи, смены, расходы или
      проверки склада, не удаляется никогда.
   3. Текущая учётная запись не удаляется никогда.
   4. Последний администратор не удаляется никогда.
   5. Остаётся та запись, где есть пароль (иначе человек не войдёт),
      затем — с точками продаж, затем — с более высокой ролью.
   ============================================================ */
(function () {
  'use strict';

  /* Коллекции и поля, где может встречаться id сотрудника */
  var REF_COLLECTIONS = ['sales', 'saleChanges', 'expenses', 'time', 'stockChecks', 'supplies', 'products'];
  var REF_FIELDS = ['userId', 'sellerId', 'authorId', 'createdBy', 'changedBy', 'cashierId', 'ownerId'];
  var ROLE_RANK = { seller: 1, dev: 2, admin: 3 };

  function text(value) {
    return String(value === null || value === undefined ? '' : value).trim();
  }

  function normUsername(value) {
    return text(value).toLowerCase().replace(/\s+/g, '');
  }

  function roleRank(role) {
    return ROLE_RANK[role] || 0;
  }

  function pointList(user) {
    var ids = user && Array.isArray(user.pointIds) ? user.pointIds.filter(Boolean) : [];
    if (!ids.length && user && user.pointId) ids = [user.pointId];
    return ids;
  }

  function hasPassword(user) {
    return !!(user && typeof user.pass === 'string' && user.pass.length > 0);
  }

  /** Сколько раз на запись сотрудника ссылаются данные сервера */
  function referenceCounts(collections) {
    var data = collections || {};
    var counts = {};
    REF_COLLECTIONS.forEach(function (collection) {
      var list = Array.isArray(data[collection]) ? data[collection] : [];
      list.forEach(function (row) {
        if (!row) return;
        REF_FIELDS.forEach(function (field) {
          var value = row[field];
          if (typeof value === 'string' && value) counts[value] = (counts[value] || 0) + 1;
        });
      });
    });
    return counts;
  }

  /**
   * Группировка записей: точные дубли (одинаковый логин) и похожие
   * (логин отличается регистром или пробелами — их не трогаем).
   */
  function groupUsers(list) {
    var records = (list || []).filter(function (u) { return u && u.id; });
    var byNormalized = {};
    var order = [];

    records.forEach(function (user) {
      var key = normUsername(user.username) || '(без логина)';
      if (!byNormalized[key]) { byNormalized[key] = []; order.push(key); }
      byNormalized[key].push(user);
    });

    var exact = [];
    var similar = [];
    var single = [];

    order.forEach(function (key) {
      var bucket = byNormalized[key];
      if (bucket.length < 2) { single.push(bucket[0]); return; }

      /* внутри «похожего» ведра делим по точному написанию логина:
         удалять можно только записи с идентичным логином */
      var bySpelling = {};
      var spellingOrder = [];
      bucket.forEach(function (u) {
        var spelling = text(u.username);
        if (!bySpelling[spelling]) { bySpelling[spelling] = []; spellingOrder.push(spelling); }
        bySpelling[spelling].push(u);
      });

      /* основным считаем написание, которое встречается чаще */
      var mainSpelling = spellingOrder[0];
      spellingOrder.forEach(function (spelling) {
        if (bySpelling[spelling].length > bySpelling[mainSpelling].length) mainSpelling = spelling;
      });

      /* записи без логина войти не могут — их не удаляем автоматически */
      if (!mainSpelling) {
        bucket.forEach(function (u) {
          similar.push({
            key: key,
            username: '',
            variants: ['(без логина)'],
            users: [u]
          });
        });
        return;
      }

      if (bySpelling[mainSpelling].length >= 2) {
        exact.push({
          key: key,
          username: mainSpelling,
          variants: spellingOrder,
          users: bySpelling[mainSpelling]
        });
      } else {
        single.push(bySpelling[mainSpelling][0]);
      }

      spellingOrder.forEach(function (spelling) {
        if (spelling === mainSpelling && bySpelling[mainSpelling].length >= 2) return;
        similar.push({
          key: key,
          username: spelling,
          variants: [spelling].concat([mainSpelling]),
          users: bySpelling[spelling]
        });
      });
    });

    return { exact: exact, similar: similar, single: single, total: records.length };
  }

  function score(user, counts, actorId) {
    var value = 0;
    if (actorId && user.id === actorId) value += 100000;   // себя не трогаем
    if (hasPassword(user)) value += 5000;                  // иначе человек не войдёт
    var points = Math.min(pointList(user).length, 10);
    value += points * 200;                                  // точки продаж важнее роли
    value += roleRank(user.role) * 50;
    if (text(user.fullName)) value += 10;
    value += Math.min(Number(user.updatedAt) || 0, Number.MAX_SAFE_INTEGER) / 1e13;
    return value;
  }

  function chooseKeeper(users, counts, actorId) {
    var keeper = null;
    var best = -Infinity;
    users.forEach(function (user) {
      var value = score(user, counts || {}, actorId);
      if (value > best) { best = value; keeper = user; }
    });
    return keeper;
  }

  function describeUser(user) {
    return {
      id: user.id,
      username: text(user.username),
      fullName: text(user.fullName),
      role: user.role || 'seller',
      points: pointList(user).length,
      pointIds: pointList(user),
      hasPassword: hasPassword(user),
      updatedAt: Number(user.updatedAt) || 0
    };
  }

  /**
   * План чистки. Возвращает группы с решениями и всё, что пропущено
   * с причиной — ничего не удаляется молча.
   */
  function buildPlan(list, collections, options) {
    var opts = options || {};
    var actorId = opts.actorId || null;
    var counts = referenceCounts(collections);
    var grouped = groupUsers(list);

    var adminTotal = (list || []).filter(function (u) { return u && u.id && u.role === 'admin'; }).length;
    var adminsMarked = 0;

    var groups = grouped.exact.map(function (group) {
      var keeper = chooseKeeper(group.users, counts, actorId);
      var remove = [];
      var skipped = [];

      group.users.forEach(function (user) {
        if (user.id === keeper.id) return;
        if (actorId && user.id === actorId) {
          skipped.push({ user: describeUser(user), reason: 'это ваша текущая учётная запись' });
          return;
        }
        if (counts[user.id]) {
          skipped.push({ user: describeUser(user), reason: 'на запись ссылаются данные (' + counts[user.id] + ')' });
          return;
        }
        var ownPoints = pointList(user);
        var keeperPoints = pointList(keeper);
        var lostPoints = ownPoints.filter(function (id) { return keeperPoints.indexOf(id) === -1; });
        if (lostPoints.length) {
          skipped.push({
            user: describeUser(user),
            reason: 'есть свои точки продаж — сначала перенесите их на оставляемую запись'
          });
          return;
        }
        if (user.role === 'admin') {
          var left = adminTotal - adminsMarked - 1;
          if (left <= 0) {
            skipped.push({ user: describeUser(user), reason: 'последний администратор' });
            return;
          }
          adminsMarked++;
        }
        remove.push(describeUser(user));
      });

      return {
        username: group.username,
        keeper: describeUser(keeper),
        remove: remove,
        skipped: skipped
      };
    });

    var removable = groups.reduce(function (sum, group) { return sum + group.remove.length; }, 0);

    return {
      groups: groups,
      similar: grouped.similar.map(function (group) {
        return { username: group.username, variants: group.variants, users: group.users.map(describeUser) };
      }),
      total: grouped.total,
      duplicates: groups.length,
      removable: removable,
      referenced: Object.keys(counts).length
    };
  }

  /** Короткая сводка для человека */
  function summary(plan) {
    if (!plan) return '';
    if (!plan.total) return 'На сервере нет записей о сотрудниках.';
    var parts = ['Записей о сотрудниках на сервере: ' + plan.total];
    if (!plan.duplicates) {
      parts.push('Дублей нет.');
    } else {
      parts.push('Групп дублей: ' + plan.duplicates + ' · лишних записей: ' + plan.removable);
    }
    if (plan.similar && plan.similar.length) {
      parts.push('Похожих логинов (регистр/пробелы): ' + plan.similar.length + ' — не трогаем.');
    }
    return parts.join('. ') + '.';
  }

  /** Полный текст отчёта: кто остаётся, кто удаляется, кто пропущен */
  function report(plan) {
    if (!plan) return '';
    var lines = [];
    lines.push('Всего записей о сотрудниках: ' + plan.total);
    lines.push('Групп с одинаковым логином: ' + plan.duplicates);
    lines.push('Записей можно удалить: ' + plan.removable);
    lines.push('');
    (plan.groups || []).forEach(function (group) {
      lines.push('Логин: ' + group.username);
      lines.push('  оставить: ' + group.keeper.id + ' · ' + (group.keeper.fullName || 'без имени') +
        ' · ' + group.keeper.role + ' · точек: ' + group.keeper.points +
        (group.keeper.hasPassword ? ' · пароль есть' : ' · пароля нет'));
      group.remove.forEach(function (u) {
        lines.push('  удалить:  ' + u.id + ' · ' + (u.fullName || 'без имени') + ' · ' + u.role + ' · точек: ' + u.points);
      });
      group.skipped.forEach(function (s) {
        lines.push('  пропуск:  ' + s.user.id + ' · ' + s.reason);
      });
      lines.push('');
    });
    (plan.similar || []).forEach(function (group) {
      lines.push('Похожие логины (не трогаем): ' + group.variants.join(', '));
    });
    return lines.join('\n');
  }

  window.SERVER_AUDIT = {
    groupUsers: groupUsers,
    buildPlan: buildPlan,
    chooseKeeper: chooseKeeper,
    referenceCounts: referenceCounts,
    normUsername: normUsername,
    pointList: pointList,
    hasPassword: hasPassword,
    describeUser: describeUser,
    summary: summary,
    report: report
  };
})();
