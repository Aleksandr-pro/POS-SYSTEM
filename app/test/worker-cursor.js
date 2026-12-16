/**
 * Курсор синхронизации и частичные выборки.
 *
 * Устройство помнит, до какого момента данные получены. Если двигать курсор
 * на частичной выборке (например, приехали только справочники), продажи,
 * которые ещё не приходили, окажутся «позади» курсора и потеряются навсегда.
 * Отсюда правило: частичная выборка курсор не двигает.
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
  const modPath = path.join(os.tmpdir(), 'pos-worker-cursor-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { cursorAfterPull };\n');
  const { cursorAfterPull } = await import('file://' + modPath);

  const since = 1000;
  check('обычная выборка двигает курсор вперёд',
    cursorAfterPull({ since: since, maxUpdated: 5000 }) === 4500);
  check('частичная выборка курсор не трогает',
    cursorAfterPull({ since: since, maxUpdated: 5000, partial: true }) === since);
  check('пустая выборка не откатывает курсор',
    cursorAfterPull({ since: since, maxUpdated: 0 }) === 500);
  check('курсор не уходит в минус',
    cursorAfterPull({ since: 0, maxUpdated: 0 }) === 0);
  check('данные старше курсора не теряются при частичной выборке',
    cursorAfterPull({ since: since, maxUpdated: 9999, partial: true }) <= since);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
