/**
 * Разовая инициализация базы через воркер (POST /api/init) и нарезка SQL.
 * Запуск: node test/db-init.js   (или npm run test:init)
 *
 * Workflow-модуль worker.js импортируется прямо в Node: там есть Request,
 * Response, crypto.subtle, btoa/atob. База D1 подменяется заглушкой, поэтому
 * проверка идёт без сети и без Cloudflare.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const WORKER = 'file://' + path.join(__dirname, '..', 'cloudflare', 'worker.js');
const INIT_KEY = 'test-init-key';

let passed = 0;
let failed = 0;

function ok(name, condition, extra) {
  if (condition) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra))); }
}

/** Заглушка D1: хранит записи в памяти и умеет отвечать на countUsers */
function makeDB() {
  const log = [];
  const tables = new Set();
  const users = [];
  let userRows = 0;

  const db = {
    log,
    users,
    addUsers: (n) => { userRows += n; },
    /** Положить запись пользователя напрямую, как будто она уже в базе */
    addUser(id, record) {
      users.push({ id: id, data: JSON.stringify(record) });
      userRows++;
    },
    readUser(id) {
      const row = users.find((item) => item.id === id);
      return row ? JSON.parse(row.data) : null;
    },
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          log.push(sql);
          if (/^create table/i.test(sql)) tables.add(sql.split(/\s+/)[2]);
          if (/insert into records/i.test(sql) && /'users'/i.test(sql)) userRows++;
          if (/^insert into records/i.test(sql) && args.length >= 3) {
            users.push({ id: args[1], data: args[2] });
          }
          if (/^update records set data=/i.test(sql)) {
            const record = JSON.parse(args[0]);
            const row = users.find((item) => item.id === args[2]);
            if (row) row.data = JSON.stringify(record);
          }
          return { success: true };
        },
        async all() {
          if (/from records/i.test(sql) && /collection='users'/i.test(sql)) {
            let rows = users.slice();
            if (/lower\(json_extract/.test(sql)) {
              const wanted = String(args[0] || '').toLowerCase();
              rows = rows.filter((row) => {
                try { return String(JSON.parse(row.data).username || '').toLowerCase() === wanted; }
                catch (e) { return false; }
              });
            }
            return { results: rows };
          }
          return { results: [] };
        },
        async first() {
          if (/count\(\*\)/i.test(sql)) return { n: userRows };
          // поиск пользователя по логину (вход)
          if (/lower\(json_extract/i.test(sql)) {
            const wanted = String(args[0] || '').toLowerCase();
            return users.find((row) => {
              try { return String(JSON.parse(row.data).username || '').toLowerCase() === wanted; }
              catch (e) { return false; }
            }) || null;
          }
          return null;
        }
      };
    }
  };
  return db;
}

function makeEnv(db) {
  return {
    DB: db || makeDB(),
    JWT_SECRET: 'secret-for-tests',
    INIT_KEY: INIT_KEY
  };
}

function call(worker, env, path_, init) {
  const request = new Request('https://example.workers.dev' + path_, init);
  return worker.fetch(request, env);
}

(async function main() {
  const worker = (await import(WORKER)).default;
  const { splitStatements } = await import('file://' + path.join(ROOT, 'scripts', 'db-init.mjs'));

  console.log('\n=== Инициализация базы через воркер ===');

  console.log('\n1. Нарезка SQL');
  {
    const sql = [
      '-- комментарий с ; внутри',
      'CREATE TABLE a (id TEXT);',
      "INSERT INTO a VALUES ('x;y');",
      '-- ещё комментарий',
      "INSERT INTO a VALUES ('it''s ok');",
      ''
    ].join('\n');
    const list = splitStatements(sql);
    ok('три запроса', list.length === 3, list.length);
    ok('запятая с точкой с запятой внутри кавычек не режет', list[1] === "INSERT INTO a VALUES ('x;y')", list[1]);
    ok('экранированный апостроф сохранён', list[2] === "INSERT INTO a VALUES ('it''s ok')", list[2]);
    ok('комментарии выкинуты', list.every(s => s.indexOf('--') === -1));

    const real = splitStatements(fs.readFileSync(path.join(ROOT, 'app', 'cloudflare', 'schema.sql'), 'utf8'));
    ok('схема режется на 7 запросов', real.length === 7, real.length);
    const seed = splitStatements(fs.readFileSync(path.join(ROOT, 'app', 'cloudflare', 'seed.sql'), 'utf8'));
    ok('в seed.sql 40 записей (34 сотрудника, 5 точек, meta)', seed.length === 40, seed.length);
    ok('seed.sql начинается с сотрудников', /^INSERT INTO records.*'users'/i.test(seed[0]), seed[0].slice(0, 40));
  }

  console.log('\n2. Ключ инициализации');
  {
    const env = makeEnv();
    const noKey = await call(worker, env, '/api/init?key=wrong', {
      method: 'POST',
      body: JSON.stringify({ statements: ['SELECT 1'] })
    });
    ok('неверный ключ → 403', noKey.status === 403, noKey.status);

    const disabled = await call(worker, { DB: makeDB(), JWT_SECRET: 'x' }, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ statements: ['SELECT 1'] })
    });
    ok('без INIT_KEY в переменных → 403', disabled.status === 403, disabled.status);

    const bad = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ nope: true })
    });
    ok('без statements → 400', bad.status === 400, bad.status);
  }

  console.log('\n3. Заливка в пустую базу');
  {
    const db = makeDB();
    const env = makeEnv(db);
    const statements = ['CREATE TABLE records (id TEXT)', "INSERT INTO records (collection, id) VALUES ('users', 'u1')"];
    const response = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ statements })
    });
    const data = await response.json();
    ok('ответ 200', response.status === 200, response.status);
    ok('применено 2 запроса', data.applied === 2, data.applied);
    ok('ошибок нет', Array.isArray(data.failed) && data.failed.length === 0, data.failed);
    ok('счётчик сотрудников = 1', data.users === 1, data.users);
    ok('SQL дошёл до базы', db.log.length === 2, db.log);
  }

  console.log('\n4. Живую базу не перезаписываем');
  {
    const db = makeDB();
    db.addUsers(34);
    const env = makeEnv(db);
    const response = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ statements: ["INSERT INTO records (collection, id) VALUES ('users', 'evil')"] })
    });
    const data = await response.json();
    ok('409 при непустой базе', response.status === 409, response.status);
    ok('причина объяснена', /уже инициализирована/.test(data.error), data.error);
    ok('ничего не выполнилось', db.log.length === 0, db.log);

    const forced = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ statements: ['SELECT 1'], force: true })
    });
    ok('с force всё же выполняется', forced.status === 200, forced.status);
  }

  console.log('\n5. Ошибка в одном запросе не роняет остальные');
  {
    const db = makeDB();
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/broken/i.test(sql)) {
        return { bind() { return this; }, run: async () => { throw new Error('нет такой таблицы'); }, all: async () => ({ results: [] }), first: async () => ({ n: 0 }) };
      }
      return originalPrepare(sql);
    };
    const response = await call(worker, makeEnv(db), '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ statements: ['SELECT broken', 'SELECT 1'] })
    });
    const data = await response.json();
    ok('ответ 207 (частично)', response.status === 207, response.status);
    ok('один запрос прошёл', data.applied === 1, data.applied);
    ok('ошибка описана', data.failed.length === 1 && /нет такой таблицы/.test(data.failed[0].error), data.failed);
  }

  console.log('\n6. health и остальные маршруты живы');
  {
    const db = makeDB();
    db.addUsers(34);
    const health = await call(worker, makeEnv(db), '/api/health');
    const data = await health.json();
    ok('/api/health → 200', health.status === 200, health.status);
    ok('видит 34 сотрудника', data.users === 34, data.users);
    ok('секрет на месте', data.hasSecret === true);

    const unauthorized = await call(worker, makeEnv(db), '/api/bootstrap');
    ok('/api/bootstrap без токена → 401', unauthorized.status === 401, unauthorized.status);

    const unknown = await call(worker, makeEnv(db), '/api/ничего');
    ok('неизвестный путь без токена → 401 (сначала авторизация)', unknown.status === 401, unknown.status);

    const initNoKey = await call(worker, makeEnv(db), '/api/init');
    ok('init без ключа → 403', initNoKey.status === 403, initNoKey.status);
  }

  console.log('\n7. Привязка базы под другим именем (панель Cloudflare)');
  {
    const db = makeDB();
    db.addUsers(7);
    const viaPosBase = await call(worker, { POS_BASE: db, JWT_SECRET: 'x' }, '/api/health');
    const data = await viaPosBase.json();
    ok('POS_BASE работает как DB', viaPosBase.status === 200, viaPosBase.status);
    ok('видит 7 сотрудников', data.users === 7, data.users);
    ok('в ответе видно, как названа привязка', data.dbBinding === 'POS_BASE', data.dbBinding);

    const noDb = await call(worker, { JWT_SECRET: 'x' }, '/api/health');
    ok('/api/health без базы всё равно отвечает 200', noDb.status === 200, noDb.status);
    const noDbData = await noDb.json();
    ok('и говорит, что базы нет', noDbData.db === false && noDbData.ok === false, noDbData);
    ok('перечисляет возможности кода', Array.isArray(noDbData.features) && noDbData.features.indexOf('init') !== -1, noDbData.features);

    const loginNoDb = await call(worker, { JWT_SECRET: 'x' }, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'a', password: 'b' })
    });
    ok('вход без базы → 500 с подсказкой', loginNoDb.status === 500, loginNoDb.status);

    for (const name of ['DATABASE', 'D1']) {
      const env = { JWT_SECRET: 'x' };
      env[name] = makeDB();
      const response = await call(worker, env, '/api/health');
      ok('привязка ' + name + ' тоже принимается', response.status === 200, name);
    }
  }

  console.log('\n9. Сброс пароля по ключу инициализации');
  {
    const db = makeDB();
    // Дубль записи с другим паролем — так и было в живой базе: вход попадал в старую копию
    db.addUser('user-owner-1', { id: 'user-owner-1', username: 'owner', fullName: 'Владелец', role: 'admin', pass: 'old-hash' });
    db.addUser('user-owner-2', { id: 'user-owner-2', username: 'owner', fullName: 'Владелец', role: 'admin', pass: 'other-hash' });
    const env = makeEnv(db);

    const reset = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'set-password', username: 'owner', password: 'owner' })
    });
    const resetData = await reset.json();
    ok('сброс пароля → 200', reset.status === 200, reset.status);
    ok('обновлены все записи с этим логином', resetData.records === 2, resetData.records);
    ok('обе копии получили новый хеш',
      db.readUser('user-owner-1').pass === db.readUser('user-owner-2').pass &&
      db.readUser('user-owner-1').pass !== 'old-hash');
    ok('химия пароля в формате pbkdf2', String(db.readUser('user-owner-1').pass).indexOf('pbkdf2$') === 0);

    const login = await call(worker, env, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'owner', password: 'owner' })
    });
    ok('после сброса вход работает', login.status === 200, login.status);

    const wrong = await call(worker, env, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'owner', password: 'не-тот' })
    });
    ok('с неверным паролем не пускает', wrong.status === 401, wrong.status);

    const unknown = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'set-password', username: 'нет-такого', password: 'x' })
    });
    ok('неизвестный логин → 404', unknown.status === 404, unknown.status);

    const noKey = await call(worker, env, '/api/init', {
      method: 'POST',
      body: JSON.stringify({ action: 'set-password', username: 'owner' })
    });
    ok('без ключа инициализации → 403', noKey.status === 403, noKey.status);

    const list = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'list-users' })
    });
    const listData = await list.json();
    ok('список логинов → 200', list.status === 200, list.status);
    ok('в списке обе записи', listData.count === 2, listData.count);
    ok('пароли в список не попадают', JSON.stringify(listData).indexOf('pbkdf2') === -1);
  }

  console.log('\n10. Создание админа по ключу инициализации');
  {
    const db = makeDB();
    const env = makeEnv(db);

    const created = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'create-user', username: 'owner', password: 'owner', role: 'admin', fullName: 'Владелец' })
    });
    const createdData = await created.json();
    ok('создание админа → 200', created.status === 200, created.status);
    ok('роль admin', createdData.role === 'admin', createdData.role);

    const login = await call(worker, env, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'owner', password: 'owner' })
    });
    ok('созданный админ входит', login.status === 200, login.status);

    const again = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'create-user', username: 'owner', password: 'другой' })
    });
    ok('повторное создание того же логина → 409', again.status === 409, again.status);

    const short = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'create-user', username: 'newbie', password: '123' })
    });
    ok('короткий пароль → 400', short.status === 400, short.status);

    const noKeyCreate = await call(worker, env, '/api/init', {
      method: 'POST',
      body: JSON.stringify({ action: 'create-user', username: 'x', password: 'yyyyyy' })
    });
    ok('создание без ключа → 403', noKeyCreate.status === 403, noKeyCreate.status);
  }

  console.log('\n11. Перенос точек на заготовки (логин = пароль)');
  {
    const db = makeDB();
    const env = makeEnv(db);
    // настоящий аккаунт с точкой и заготовка без точки — один и тот же человек
    db.addUser('real-alina', { id: 'real-alina', username: 'alina_', fullName: 'Шойнова Алина', role: 'seller', pointId: 'p1', pointIds: ['p1'] });
    db.addUser('seed-alina', { id: 'seed-alina', username: 'alina', fullName: 'Шойнова  Алина ', role: 'seller', pointId: null, pointIds: [] });
    db.addUser('seed-nobody', { id: 'seed-nobody', username: 'nobody', fullName: 'Никто Никтович', role: 'seller', pointId: null, pointIds: [] });

    const dry = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'assign-points', usernames: ['alina', 'nobody'] })
    });
    const dryData = await dry.json();
    ok('план без применения → 200', dry.status === 200, dry.status);
    ok('в плане один человек', dryData.planned === 1, dryData.planned);
    ok('ничего не записано', dryData.applied === 0 && (db.readUser('seed-alina').pointIds || []).length === 0);
    ok('ФИО с лишними пробелами и регистром сопоставилось', (dryData.plan[0] || {}).from === 'alina_', dryData.plan);
    ok('без однофамильца попал в unmatched', (dryData.unmatched || []).length === 1, dryData.unmatched);

    const applied = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'assign-points', usernames: ['alina', 'nobody'], apply: true })
    });
    const appliedData = await applied.json();
    ok('применение → 200', applied.status === 200, applied.status);
    ok('обновлена одна запись', appliedData.applied === 1, appliedData.applied);
    ok('у заготовки появилась точка', JSON.stringify(db.readUser('seed-alina').pointIds) === '["p1"]', db.readUser('seed-alina').pointIds);
    ok('pointId тоже проставлен', db.readUser('seed-alina').pointId === 'p1', db.readUser('seed-alina').pointId);
    ok('настоящий аккаунт не тронут', JSON.stringify(db.readUser('real-alina').pointIds) === '["p1"]');

    const again = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'assign-points', usernames: ['alina'] })
    });
    const againData = await again.json();
    ok('повтор не плодит работы', againData.planned === 0 && againData.alreadyHavePoints === 1, againData);

    const noList = await call(worker, env, '/api/init?key=' + INIT_KEY, {
      method: 'POST',
      body: JSON.stringify({ action: 'assign-points' })
    });
    ok('без списка логинов → 400', noList.status === 400, noList.status);
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
