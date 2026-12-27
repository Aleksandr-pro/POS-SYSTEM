/**
 * Сервер не должен терять назначения товара на точки и его категорию.
 *
 * Жалоба: «у товаров пропадают категории, назначение на точках пишет, что
 * товар отсутствует в наличии, хотя в продаже была выбита». Одна из причин —
 * устройство без точек/категорий присылает `pointIds: []` / `categoryId: ''`,
 * и сервер принимал это как есть. Теперь такие поля не перетираются; снять
 * точки вручную по-прежнему можно — карточка товара ставит `pointsClearedAt`.
 *
 * Запуск: node test/product-links-server.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

let okCount = 0, failCount = 0;
function ok(name, cond, extra) {
  if (cond) { okCount++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { failCount++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

(async () => {
  console.log('\n=== Сервер: назначения товара и категория при синхронизации ===');
  const workerPath = path.join(__dirname, '..', 'cloudflare', 'worker.js');
  const src = fs.readFileSync(workerPath, 'utf8');
  const modPath = path.join(os.tmpdir(), 'pos-worker-product-links-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { mergeProductLinks };\n');
  const mod = await import('file://' + modPath);
  const merge = mod.mergeProductLinks;

  const stored = {
    id: 'pr1', name: 'Ариэль Русалка', price: 2000, categoryId: 'c1',
    pointIds: ['p1', 'p2'], updatedAt: 1000
  };

  // 1. Устройство без категорий и точек
  const poor = merge(stored, {
    id: 'pr1', name: 'Ариэль Русалка', price: 2100, categoryId: '', pointIds: [], updatedAt: 2000
  });
  ok('категория не стёрта', poor.record.categoryId === 'c1', String(poor.record.categoryId));
  ok('назначение на точках не стёрто', poor.record.pointIds.join(',') === 'p1,p2', JSON.stringify(poor.record.pointIds));
  ok('цена из новой записи сохранена', poor.record.price === 2100, String(poor.record.price));
  ok('сервер знает, что поля восстановлены', poor.restored === true, String(poor.restored));

  // 2. Осознанное снятие всех точек (карточка ставит pointsClearedAt)
  const cleared = merge(stored, {
    id: 'pr1', name: 'Ариэль Русалка', price: 2000, categoryId: 'c1', pointIds: [], pointsClearedAt: 3000, updatedAt: 3000
  });
  ok('снятие всех точек по кнопке применяется', Array.isArray(cleared.record.pointIds) && cleared.record.pointIds.length === 0,
    JSON.stringify(cleared.record.pointIds));
  ok('отметка о снятии сохраняется', cleared.record.pointsClearedAt === 3000, String(cleared.record.pointsClearedAt));

  // 3. Полный список точек: снятие одной точки работает как раньше
  const partial = merge(stored, {
    id: 'pr1', name: 'Ариэль Русалка', price: 2000, categoryId: 'c1', pointIds: ['p1'], updatedAt: 4000
  });
  ok('снятая точка убирается', partial.record.pointIds.join(',') === 'p1', JSON.stringify(partial.record.pointIds));
  ok('полный список не считается восстановлением', partial.restored === false, String(partial.restored));

  // 4. Пометка о снятии живёт, пока точки не выбрали снова
  const reAdded = merge(
    { id: 'pr1', categoryId: 'c1', pointIds: [], pointsClearedAt: 3000, updatedAt: 3000 },
    { id: 'pr1', categoryId: 'c1', pointIds: ['p2'], updatedAt: 5000 }
  );
  ok('после выбора точки пометка о снятии убрана', reAdded.record.pointsClearedAt === undefined && reAdded.record.pointIds.join(',') === 'p2',
    JSON.stringify(reAdded.record));

  // 5. Новый товар (на сервере ещё нет) пишется как есть
  const fresh = merge(null, { id: 'new', categoryId: 'c1', pointIds: ['p1'], updatedAt: 1 });
  ok('новый товар не теряет точек', fresh.record.pointIds.join(',') === 'p1' && fresh.restored === false,
    JSON.stringify(fresh.record));

  // 6. Товар без назначений на сервере и в новой записи — ничего не выдумываем
  const empty = merge({ id: 'pr2', categoryId: 'c1', pointIds: [], updatedAt: 10 },
    { id: 'pr2', categoryId: 'c1', pointIds: [], updatedAt: 20 });
  ok('пустое не превращается в назначения', empty.record.pointIds.length === 0 && empty.restored === false,
    JSON.stringify(empty.record));

  try { fs.unlinkSync(modPath); } catch (e) { /* временный файл */ }
  console.log('\n=== Итог: ' + okCount + ' успешно, ' + failCount + ' с ошибками ===');
  process.exit(failCount ? 1 : 0);
})();
