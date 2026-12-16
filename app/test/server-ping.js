/**
 * Дешёвый пинг: «есть ли что-то новое».
 *
 * Раньше пинг делал GROUP BY по всей таблице records — с ростом базы это
 * съедало дневной лимит D1 к вечеру. Теперь версии лежат в таблице versions:
 * одна строка на коллекцию. Тест доказывает, что пинг не читает records.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
  const modPath = path.join(os.tmpdir(), 'pos-worker-ping-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { dataVersion, handlePing, catalogVersions };\n');
  const { dataVersion, handlePing, catalogVersions } = await import('file://' + modPath);

  // подставная D1: считает запросы и запоминает SQL
  let queries = 0;
  let sqls = [];
  function makeEnv() {
    queries = 0;
    sqls = [];
    return {
      DB: {
        prepare(sql) {
          queries++;
          sqls.push(sql);
          return {
            bind() { return this; },
            first: async () => (/MAX\(v\)/.test(sql) ? { v: 1796000000000, d: 1795000000000 } : null),
            all: async () => (/FROM versions/.test(sql)
              ? { results: [
                { collection: 'sales', v: 1796000000000, d: 1795000000000 },
                { collection: 'products', v: 1795000000000, d: 0 }
              ] }
              : { results: [] }),
            run: async () => ({})
          };
        },
        batch: async () => ({})
      }
    };
  }

  const env = makeEnv();

  // ---- dataVersion: одна строка из versions ----
  const version = await dataVersion(env);
  check('версия читается из таблицы versions', /FROM versions/.test(sqls[0]), sqls[0]);
  check('версия отдаёт время обновления и удаления', version.v === 1796000000000 && version.d === 1795000000000, JSON.stringify(version));
  check('на версию — ровно один запрос', queries === 1, 'запросов: ' + queries);

  // ---- catalogVersions: 12 строк вместо GROUP BY по records ----
  queries = 0; sqls = [];
  const cats = await catalogVersions(env);
  check('версии коллекций без GROUP BY по records', !/FROM records/.test(sqls.join(' ')), sqls.join(' | ').slice(0, 120));
  check('версии коллекций вернулись словарём', !!cats && cats.sales && cats.sales.v === 1796000000000);

  // ---- handlePing целиком ----
  const pingEnv = makeEnv();
  await handlePing(pingEnv);                 // первый вызов создаёт таблицы/индексы
  const afterWarm = pingEnv.DB;
  queries = 0; sqls = [];

  const response = await handlePing(pingEnv);
  const body = await response.json();
  check('пинг отвечает ok', body.ok === true);
  check('пинг отдаёт версии', body.v === 1796000000000 && body.d === 1795000000000);
  check('пинг не трогает таблицу records', !/FROM records/.test(sqls.join(' ')), sqls.join(' | ').slice(0, 160));
  check('пинг укладывается в 3 запроса', queries <= 3, 'запросов: ' + queries);

  // ---- пустая база: нули вместо падения ----
  const empty = { DB: { prepare: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({}), bind() { return this; } }), batch: async () => ({}) } };
  const zero = await dataVersion(empty);
  check('пустая база — нули, без ошибки', zero.v === 0 && zero.d === 0);

  // ---- в схеме есть таблица версий ----
  const schema = fs.readFileSync(path.join(__dirname, '..', '..', 'db', 'schema.sql'), 'utf8');
  check('в схеме есть таблица versions', /CREATE TABLE IF NOT EXISTS versions/.test(schema));
  check('воркер создаёт versions сам', /CREATE TABLE IF NOT EXISTS versions/.test(src));
  check('версии двигаются после записи', /bumpVersions\(env, versionTouches\)/.test(src));
  check('есть сброс лимита на следующую полночь UTC', /function nextQuotaResetAt/.test(src));

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
