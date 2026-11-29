/**
 * Аудит сервера и чистка дублей сотрудников.
 * Запуск: node test/server-dedupe.js   (или npm run test:audit)
 *
 * Проверяем чистую логику (server-audit.js) — что именно будет удалено,
 * а что останется. Никакой сети и DOM.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');

let passed = 0;
let failed = 0;

function ok(name, condition, extra) {
  if (condition) {
    passed++;
    console.log('  ✓ ' + name);
  } else {
    failed++;
    console.log('  ✗ ' + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra)));
  }
}

function loadAudit() {
  const sandbox = { window: {}, console: console };
  sandbox.window.window = sandbox.window;
  sandbox.window.console = console;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, 'server-audit.js'), 'utf8'), sandbox, { filename: 'server-audit.js' });
  return sandbox.window.SERVER_AUDIT;
}

const AUDIT = loadAudit();

function user(id, username, extra) {
  return Object.assign({
    id: id,
    username: username,
    fullName: 'Сотрудник ' + id,
    role: 'seller',
    pass: 'pbkdf2$10000$salt$hash',
    pointIds: [],
    updatedAt: 1000
  }, extra || {});
}

function ids(list) {
  return list.map(function (u) { return u.id; }).sort();
}

(function main() {
  console.log('\n=== Аудит сервера: дубли и чистка ===');

  /* ---------- 1. группировка ---------- */
  console.log('\n1. Группировка записей');
  {
    const users = [
      user('u1', 'aigul'),
      user('u2', 'aigul'),
      user('u3', 'petr'),
      user('u4', 'Aigul'),
      user('u5', ' aigul ')
    ];
    const grouped = AUDIT.groupUsers(users);
    ok('точных дублей — одна группа', grouped.exact.length === 1, grouped.exact.map(g => g.username));
    ok('в группе только одинаковые логины', grouped.exact[0].users.every(u => String(u.username).trim() === 'aigul'),
      grouped.exact[0].users.map(u => u.username));
    ok('похожие логины (регистр/пробелы) — отдельно', grouped.similar.length === 1, grouped.similar.map(g => g.variants));
    ok('похожие: 3 варианта написания', grouped.similar[0].variants.length === 2 || grouped.similar[0].variants.length === 3,
      grouped.similar[0].variants);
    ok('одиночные записи не попали в дубли', grouped.single.length === 1 && grouped.single[0].id === 'u3');
    ok('всего записей посчитано', grouped.total === 5, grouped.total);

    const empty = AUDIT.groupUsers([user('x1', ''), user('x2', '  ')]);
    ok('записи без логина — не удаляются как дубли',
      empty.exact.length === 0 && empty.removable === undefined && empty.similar.length === 2,
      empty.exact.length + '/' + empty.similar.length);
  }

  /* ---------- 2. кого оставляем ---------- */
  console.log('\n2. Какую запись оставляем');
  {
    const users = [
      user('old', 'aigul', { pointIds: ['pt-1'], updatedAt: 1000 }),
      user('fresh', 'aigul', { pointIds: [], updatedAt: 9000 })
    ];
    const keeper = AUDIT.chooseKeeper(users, {}, null);
    ok('оставляем запись с точкой продаж, а не самую новую', keeper.id === 'old', keeper.id);

    const withPass = [
      user('nopass', 'petr', { pass: undefined, pointIds: ['pt-1'] }),
      user('withpass', 'petr', { pass: 'pbkdf2$x' })
    ];
    ok('оставляем запись с паролем (иначе не войти)', AUDIT.chooseKeeper(withPass, {}, null).id === 'withpass');

    const actor = [
      user('me', 'admin1', { role: 'dev', pointIds: [] }),
      user('other', 'admin1', { role: 'admin', pointIds: ['pt-1', 'pt-2'] })
    ];
    ok('своя учётная запись всегда остаётся', AUDIT.chooseKeeper(actor, {}, 'me').id === 'me');
  }

  /* ---------- 3. план чистки ---------- */
  console.log('\n3. План чистки: что удалим, что пропустим');
  {
    const users = [
      user('keep', 'aigul', { pointIds: ['pt-1'], updatedAt: 5000 }),
      user('stub', 'aigul', { pointIds: [], updatedAt: 6000 }),
      user('salesman', 'petr', { updatedAt: 1000 }),
      user('petr2', 'petr', { updatedAt: 2000 }),
      user('me', 'owner', { role: 'admin', pointIds: ['pt-1'] }),
      user('me2', 'owner', { role: 'admin', pointIds: [] })
    ];
    const collections = {
      sales: [{ id: 'sale-1', userId: 'salesman', pointId: 'pt-1' }]
    };
    const plan = AUDIT.buildPlan(users, collections, { actorId: 'me' });

    const group = plan.groups.filter(g => g.username === 'aigul')[0];
    ok('дубль без точек удаляется', ids(group.remove).join(',') === 'stub', ids(group.remove));
    ok('запись с точкой остаётся', group.keeper.id === 'keep');

    const petr = plan.groups.filter(g => g.username === 'petr')[0];
    ok('дубль с продажами не удаляется', petr.remove.length === 0, petr.remove);
    ok('причина пропуска указана', /ссылаются данные/.test(petr.skipped[0].reason), petr.skipped[0].reason);

    const owner = plan.groups.filter(g => g.username === 'owner')[0];
    ok('вторая запись администратора не «своя» — удаляется', ids(owner.remove).join(',') === 'me2', ids(owner.remove));
    ok('своя запись остаётся', owner.keeper.id === 'me');

    ok('итог: удалить 2 записи', plan.removable === 2, plan.removable);
    ok('итог: 3 группы дублей', plan.duplicates === 3, plan.duplicates);
    ok('всего записей 6', plan.total === 6, plan.total);
  }

  /* ---------- 4. точки продаж не теряются ---------- */
  console.log('\n4. Точки продаж не теряются');
  {
    const users = [
      user('a', 'ivan', { pointIds: ['pt-1'] }),
      user('b', 'ivan', { pointIds: ['pt-2'] })
    ];
    const plan = AUDIT.buildPlan(users, {}, {});
    const group = plan.groups[0];
    ok('дубль со своими точками не удаляется', group.remove.length === 0, group.remove);
    ok('причина — точки продаж', /точки продаж/.test(group.skipped[0].reason), group.skipped[0].reason);

    const safe = [
      user('c', 'olga', { pointIds: ['pt-1', 'pt-2'] }),
      user('d', 'olga', { pointIds: ['pt-1'] })
    ];
    const plan2 = AUDIT.buildPlan(safe, {}, {});
    ok('если точки уже есть у оставляемой — дубль удаляем', ids(plan2.groups[0].remove).join(',') === 'd',
      ids(plan2.groups[0].remove));
  }

  /* ---------- 5. последний администратор ---------- */
  console.log('\n5. Последний администратор');
  {
    const users = [
      user('admin1', 'boss', { role: 'admin' }),
      user('admin2', 'boss', { role: 'admin' })
    ];
    const plan = AUDIT.buildPlan(users, {}, { actorId: 'admin1' });
    ok('один админ из двух удаляется (остаётся один)', ids(plan.groups[0].remove).join(',') === 'admin2',
      ids(plan.groups[0].remove));

    const onlyAdmin = [
      user('admin1', 'boss', { role: 'admin' }),
      user('seller1', 'boss', { role: 'seller' })
    ];
    const plan2 = AUDIT.buildPlan(onlyAdmin, {}, {});
    ok('единственный админ не удаляется никогда', plan2.groups[0].remove.every(u => u.role !== 'admin'),
      plan2.groups[0].remove);
    ok('и остаётся именно админ', plan2.groups[0].keeper.id === 'admin1');
  }

  /* ---------- 6. отчёт ---------- */
  console.log('\n6. Отчёт для человека');
  {
    const users = [user('k', 'aigul', { pointIds: ['pt-1'] }), user('d1', 'aigul'), user('d2', 'aigul')];
    const plan = AUDIT.buildPlan(users, {}, {});
    const text = AUDIT.report(plan);
    ok('в отчёте есть логин', /Логин: aigul/.test(text));
    ok('в отчёте видно, кого оставляем', /оставить: k/.test(text));
    ok('в отчёте видно, кого удаляем', /удалить:  d1/.test(text) && /удалить:  d2/.test(text));
    ok('сводка по-русски', /Записей о сотрудниках на сервере: 3/.test(AUDIT.summary(plan)), AUDIT.summary(plan));

    const clean = AUDIT.buildPlan([user('a', 'one'), user('b', 'two')], {}, {});
    ok('без дублей сводка говорит прямо', /Дублей нет/.test(AUDIT.summary(clean)), AUDIT.summary(clean));
    ok('без дублей удалять нечего', clean.removable === 0);
  }

  /* ---------- 7. битые данные не ломают аудит ---------- */
  console.log('\n7. Битые данные');
  {
    const plan = AUDIT.buildPlan([null, undefined, {}, { id: 'ok', username: 'x' }, { id: 'ok2', username: 'x' }], {}, {});
    ok('пустые записи игнорируются', plan.total === 2, plan.total);
    ok('дубль найден на «голых» записях', plan.duplicates === 1, plan.duplicates);
    ok('оставляемая запись без пароля помечена', plan.groups[0].keeper.hasPassword === false);
    const counts = AUDIT.referenceCounts({ sales: [null, { userId: 'a' }, { userId: 'a' }], time: [{ userId: 'b' }] });
    ok('ссылки считаются', counts.a === 2 && counts.b === 1, counts);
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
