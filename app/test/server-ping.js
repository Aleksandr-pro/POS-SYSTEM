/**
 * Дешёвый пинг сервера: «есть ли что-то новое».
 *
 * Читает только максимумы времени из индексов — две строки вместо сотен.
 * Проверяем саму функцию dataVersion и ответ /api/ping на подставной базе.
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
  fs.writeFileSync(modPath, src + '\nexport { dataVersion, handlePing };\n');
  const { dataVersion, handlePing } = await import('file://' + modPath);

  // подставная D1: считает, сколько раз её дёрнули
  let queries = 0;
  const env = {
    DB: {
      prepare(sql) {
        queries++;
        return { first: async () => (/MAX\(updated_at\)/.test(sql) ? { v: 1796000000000, d: 1795000000000 } : null), run: async () => ({}) };
      }
    }
  };

  const version = await dataVersion(env);
  check('версия данных читается одним запросом', version.v === 1796000000000 && version.d === 1795000000000, JSON.stringify(version));
  check('на версию — ровно один запрос к базе', queries === 1, 'запросов: ' + queries);

  const before = queries;
  const response = await handlePing(env);
  const body = await response.json();
  check('пинг отвечает ok', body.ok === true);
  check('пинг отдаёт версии', body.v === 1796000000000 && body.d === 1795000000000);
  check('пинг не читает таблицу построчно', queries - before <= 4, 'запросов за пинг: ' + (queries - before));

  // пустая база: нули вместо падения
  const empty = { DB: { prepare: () => ({ first: async () => null, run: async () => ({}) }) } };
  const zero = await dataVersion(empty);
  check('пустая база — нули, без ошибки', zero.v === 0 && zero.d === 0);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
