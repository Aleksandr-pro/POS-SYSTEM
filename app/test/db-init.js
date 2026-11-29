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

/** Заглушка D1: запоминает запросы и умеет отвечать на countUsers */
function makeDB() {
  const log = [];
  const tables = new Set();
  let userRows = 0;

  return {
    log,
    addUsers: (n) => { userRows += n; },
    prepare(sql) {
      return {
        bind() { return this; },
        async run() {
          log.push(sql);
          if (/^create table/i.test(sql)) tables.add(sql.split(/\s+/)[2]);
          if (/insert into records/i.test(sql) && /'users'/i.test(sql)) userRows++;
          return { success: true };
        },
        async all() { return { results: [] }; },
        async first() {
          if (/count\(\*\)/i.test(sql)) return { n: userRows };
          return null;
        }
      };
    }
  };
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

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
