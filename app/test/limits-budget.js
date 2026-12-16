/**
 * Страж лимитов: «не кончится к 18:00» и «вечер админа не пострадает».
 *
 * Тест статический (по коду воркера) + арифметика на 35 пользователей.
 * Его задача — падать, если кто-то снова добавит в частый запрос чтение
 * всей таблицы records или вернёт обрезку снимка.
 */
const fs = require('fs');
const path = require('path');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

const worker = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8');

function fnBody(src, name) {
  const start = src.indexOf('async function ' + name + '(');
  if (start === -1) return '';
  const end = src.indexOf('\nasync function ', start + 10);
  return src.slice(start, end === -1 ? start + 4000 : end);
}

console.log('1. Горячие запросы не читают всю таблицу');
const ping = fnBody(worker, 'handlePing');
const dver = fnBody(worker, 'dataVersion');
const cver = fnBody(worker, 'catalogVersions');
check('handlePing без GROUP BY по records', !/GROUP BY/.test(ping));
check('dataVersion читает versions', /FROM versions/.test(dver) || /FROM versions/.test(ping));
check('catalogVersions читает versions', /SELECT collection, v, d FROM versions/.test(cver), cver.slice(0, 80));
check('версии двигаются после записи', /bumpVersions\(env, versionTouches\)/.test(worker));
check('есть таблица versions', /CREATE TABLE IF NOT EXISTS versions/.test(worker));

console.log('\n2. Снимок не обрезается');
check('нет SQL-обрезки LIMIT 20000', !/LIMIT 20000'/.test(worker) && !/LIMIT 20000\"/.test(worker));
check('bootstrap постраничный', /paged: true/.test(worker) && /hasMore/.test(fnBody(worker, 'handleBootstrap')));
check('страница по (updated_at, id) без OFFSET', /ORDER BY updated_at, id/.test(worker) && !/OFFSET/.test(fnBody(worker, 'handleBootstrap')));
check('клиент идёт по страницам', /for \(var guard = 0; guard < 500; guard\+\+\)/.test(api));
check('клиент сливает, а не заменяет коллекции', /слияние/i.test(api) && !/DB\[collection\] = incoming\.map/.test(api));
check('ошибка страницы не меняет данные', /Не удалось получить/.test(api));

console.log('\n3. Кэш с честной инвалидацией');
check('пинг кэшируется на 15 секунд', /max-age=15/.test(worker));
check('ручное обновление идёт мимо кэша', /fresh=1/.test(worker) && /fresh=1/.test(api));
check('ответ кэшируется только при 200', /fresh\.status === 200/.test(worker));

console.log('\n4. Лимит и сброс');
check('сброс лимита — следующая полночь UTC', /function nextQuotaResetAt/.test(worker));
check('сброс всегда в будущем', /if \(next <= nowMs\(\)\) next \+= DAY;/.test(worker));
check('текст для человека про 05:00', /05:00 по Актобе/.test(worker));
check('есть /api/budget', /if \(path === '\/api\/budget'/.test(worker));

console.log('\n5. Арифметика: 35 пользователей');
const users = 35;
const devices = Math.round(users * 1.2);          // 42
const deviceSyncs = 40;                            // каждые 15 минут, 10 часов
const rowsPerPing = 12;                            // строк в таблице versions
const pulls = 6;                                   // реальных «есть новое» за день
const rowsPerPull = 200;                           // PULL_LIMIT
const adminOpens = 10;
const rowsPerAdminOpen = 1200;                     // один список продаж дня
const perDevice = deviceSyncs * rowsPerPing + pulls * rowsPerPull;
const perDay = devices * perDevice + adminOpens * rowsPerAdminOpen;
const freeDay = 5000000;
const paidMonth = 25000000000;
const month = perDay * 30;

check('устройств 42 при 35 пользователях', devices === 42, 'устройств: ' + devices);
check('сутки укладываются в 5% бесплатного лимита', perDay / freeDay < 0.05,
  perDay.toLocaleString('ru-RU') + ' строк/сутки = ' + (perDay / freeDay * 100).toFixed(2) + '%');
check('месяц укладывается в 0.1% платного лимита', month / paidMonth < 0.001,
  month.toLocaleString('ru-RU') + ' строк/мес = ' + (month / paidMonth * 100).toFixed(4) + '%');
check('вечер админа — меньше 1% бесплатного суточного лимита', (adminOpens * rowsPerAdminOpen) / freeDay < 0.01,
  (adminOpens * rowsPerAdminOpen).toLocaleString('ru-RU') + ' строк за 10 открытий = ' +
  ((adminOpens * rowsPerAdminOpen) / freeDay * 100).toFixed(2) + '%');

console.log('\n6. Ничего не удаляется по сроку');
check('нет удаления старых продаж по времени', !/older than|старше \d+ дн|dropOld/i.test(worker));
check('удаления — надгробия, а не DELETE', /UPDATE records SET deleted_at=\?/.test(worker) && !/DELETE FROM records/.test(worker));

console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
if (fail) process.exit(1);
