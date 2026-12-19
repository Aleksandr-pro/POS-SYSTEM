/**
 * «Опять некоторые пользователи не видят точки».
 *
 * Что происходило: назначения точек жили в записи сотрудника, а запись
 * сотрудника на устройство продавца не приезжала — только при входе.
 * Продавец, который не выходил из приложения (а это норма: он работает
 * с ним весь день), оставался с тем набором точек, который был на момент
 * входа. После 3.6.47 фильтр стал строгим (`userPoints` показывает только
 * назначенные точки), поэтому устаревшее назначение превратилось в пустой
 * экран: «точки не вижу».
 *
 * Сервер присылает свою запись сотрудника в каждом ответе синхронизации,
 * и клиент теперь применяет её сразу (`POS_API.applySelfUser`). Тест держит
 * это поведение вместе с правилом «не выбрасывать точки, которых на
 * устройстве ещё нет» при сохранении карточки сотрудника.
 *
 * Запуск: cd app && node test/point-assign-sync.js
 */
const fs = require('fs');
const path = require('path');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  console.error('Нужен jsdom: PUPPETEER_SKIP_DOWNLOAD=1 npm i --no-save jsdom');
  process.exit(2);
}

const distPath = path.join(__dirname, '..', 'dist', 'index.html');
if (!fs.existsSync(distPath)) {
  console.error('Нет сборки: cd app && python3 build.py');
  process.exit(2);
}
const html = fs.readFileSync(distPath, 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('\n=== Точки сотрудника доезжают до устройства без повторного входа ===');
  const now = Date.now();

  const db = {
    version: 1,
    users: [{ id: 'u_s', username: 'alina', fullName: 'Алина', role: 'seller', pointIds: [], createdAt: 1 }],
    points: [
      { id: 'p1', name: 'Гипс • Skay', createdAt: 1 },
      { id: 'p2', name: 'Косички • Skay', createdAt: 1 }
    ],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Маленькие', price: 1200, pointIds: ['p1'], createdAt: 1 }],
    sales: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [], stock: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_s', at: now, pointId: 'p_old' }
  };

  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/cash', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = function () {};
    }
  });
  const w = dom.window;
  await wait(1800);

  const api = w.POS_API;
  ok('есть POS_API.applySelfUser', !!(api && typeof api.applySelfUser === 'function'));

  const seller = () => w.DB.users.filter(u => u.id === 'u_s')[0];
  const ids = () => (seller().pointIds || []).slice();

  ok('до синхронизации точек нет', ids().length === 0, 'как было на устройстве');
  ok('и продавец «без точки»', w.userPoints(seller()).length === 0);

  /* ---------- сервер прислал назначения ---------- */
  const changed = api.applySelfUser({ id: 'u_s', username: 'alina', role: 'seller', pointIds: ['p1', 'p2'], pointId: 'p1', updatedAt: now + 1000 });
  ok('назначения применились', changed === true);
  ok('точки на устройстве: p1, p2', ids().join(',') === 'p1,p2', ids().join(',') || 'пусто');
  ok('продавец снова видит свои точки', w.userPoints(seller()).length === 2, w.userPoints(seller()).map(p => p.name).join(' · '));
  ok('ложное «точки не назначены» снято', w.sellerPointsMissing(seller()) === false);
  ok('активная точка, которой больше нет, сброшена', !w.DB.session.pointId, String(w.DB.session.pointId));

  /* ---------- повторный ответ тем же набором ничего не ломает ---------- */
  const again = api.applySelfUser({ id: 'u_s', pointIds: ['p2', 'p1'], pointId: 'p2', updatedAt: now + 2000 });
  ok('тот же набор (в другом порядке) — изменений нет', again === false);
  ok('набор сохранился', ids().slice().sort().join(',') === 'p1,p2', ids().join(','));

  /* ---------- админ снял все точки: это тоже решение сервера ---------- */
  const removed = api.applySelfUser({ id: 'u_s', pointIds: [], pointId: null, updatedAt: now + 3000 });
  ok('снятие точек применяется', removed === true && ids().length === 0);
  ok('продавец видит «точки не назначены»', w.sellerPointsMissing(seller()) === true);

  /* ---------- сохранение карточки не выбрасывает точки, которых нет локально ---------- */
  w.DB.users.push({ id: 'u_k', username: 'karlygash', fullName: 'Карлыгаш', role: 'seller', pointIds: ['p1', 'p_far'], createdAt: 1 });
  w.updateUser('u_k', { pointIds: ['p1'], pointId: 'p1' });
  const kept = w.DB.users.filter(u => u.id === 'u_k')[0].pointIds;
  ok('точка с другого устройства сохранена', kept.indexOf('p_far') !== -1, kept.join(','));
  ok('и выбранная точка на месте', kept.indexOf('p1') !== -1, kept.join(','));

  /* ---------- осознанное снятие локально известной точки работает ---------- */
  w.updateUser('u_k', { pointIds: ['p_far'], pointId: 'p_far' });
  const afterKnown = w.DB.users.filter(u => u.id === 'u_k')[0].pointIds;
  ok('снятую точку (она есть на устройстве) убрали', afterKnown.indexOf('p1') === -1, afterKnown.join(','));
  ok('незнакомая точка осталась', afterKnown.indexOf('p_far') !== -1, afterKnown.join(','));

  /* ---------- цена правила: точку, которой нет на устройстве, снять нельзя ----------
     Это осознанный компромисс: сохранить доступ важнее, чем возможность снять
     назначение с устройства, которое эту точку ещё не получило. */
  w.updateUser('u_k', { pointIds: [], pointId: null });
  const keptFar = w.DB.users.filter(u => u.id === 'u_k')[0].pointIds;
  ok('незнакомая точка остаётся даже при «снять все»', keptFar.indexOf('p_far') !== -1, keptFar.join(','));
  w.DB.users = w.DB.users.filter(u => u.id !== 'u_k');

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
