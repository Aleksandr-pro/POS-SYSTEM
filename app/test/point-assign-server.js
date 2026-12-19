/**
 * «Некоторые пользователи не видят точки» — серверная часть.
 *
 * Назначения точек лежат в записи сотрудника. Но сервер отдавал коллекцию
 * `users` только администратору, продавцу — ничего. Значит, назначенная
 * администратором точка доезжала до устройства продавца лишь при повторном
 * входе: пока он не выйдет и не войдёт, у него старый набор точек, а после
 * строгого фильтра 3.6.47 — пустой экран.
 *
 * Проверяем правило сервера: сотрудник получает СВОЮ запись (и только её),
 * без хеша пароля; администратор — все записи как раньше.
 *
 * Запуск: cd app && node test/point-assign-server.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

async function loadWorker() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
  const names = ['scopeRecordsForActor', 'userPointIdList', 'stripUserSecrets']
    .filter(name => new RegExp('function ' + name + '\\s*\\(').test(src));
  const modPath = path.join(os.tmpdir(), 'pos-worker-points-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { ' + names.join(', ') + ' };\n');
  return import('file://' + modPath);
}

(async () => {
  console.log('\n=== Сервер: сотрудник получает свою запись с точками ===');
  const mod = await loadWorker();
  ok('правило скоупа найдено в worker.js', typeof mod.scopeRecordsForActor === 'function');
  if (typeof mod.scopeRecordsForActor !== 'function') {
    console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
    process.exit(1);
  }

  const seller = { id: 'u_alina', role: 'seller', pointIds: ['p1'], fullName: 'Алина' };
  const others = [
    { id: 'u_alina', role: 'seller', pointIds: ['p1', 'p2'], fullName: 'Алина', pass: 'pbkdf2$секрет' },
    { id: 'u_karly', role: 'seller', pointIds: ['p2'], fullName: 'Карлыгаш', pass: 'pbkdf2$чужой' },
    { id: 'u_owner', role: 'admin', pointIds: [], fullName: 'Владелец', pass: 'pbkdf2$админ' }
  ];

  const forSeller = mod.scopeRecordsForActor(seller, 'users', others);
  ok('сотрудник получил ровно одну запись — свою', forSeller.length === 1, 'записей: ' + forSeller.length);
  ok('это его запись', forSeller[0] && forSeller[0].id === 'u_alina');
  ok('назначенные точки внутри записи', forSeller[0] && forSeller[0].pointIds.join(',') === 'p1,p2', forSeller[0] && forSeller[0].pointIds.join(','));
  ok('чужая запись не пришла', !forSeller.some(u => u && u.id === 'u_karly'));
  ok('хеш пароля не отдаём', forSeller[0] && forSeller[0].pass === undefined);

  const forAdmin = mod.scopeRecordsForActor({ id: 'u_owner', role: 'admin' }, 'users', others);
  ok('администратор видит всех, как раньше', forAdmin.length === 3, 'записей: ' + forAdmin.length);
  ok('у администратора пароли на месте (серверная запись не портится)', forAdmin[0].pass === 'pbkdf2$секрет');

  const forDev = mod.scopeRecordsForActor({ id: 'u_dev', role: 'dev' }, 'users', others);
  ok('разработчику отдаём всё (права не сузили)', forDev.length === 3, 'записей: ' + forDev.length);

  /* ---------- точки: продавец по-прежнему только свои ---------- */
  const points = [
    { id: 'p1', name: 'Гипс • Skay' }, { id: 'p2', name: 'Косички • Skay' }, { id: 'p3', name: 'Гипс • Керуен' }
  ];
  const sellerPoints = mod.scopeRecordsForActor({ id: 'u_alina', role: 'seller', pointIds: ['p2'] }, 'points', points);
  ok('продавец получает только назначенные точки', sellerPoints.length === 1 && sellerPoints[0].id === 'p2',
    sellerPoints.map(p => p.name).join(', ') || 'ничего');

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
