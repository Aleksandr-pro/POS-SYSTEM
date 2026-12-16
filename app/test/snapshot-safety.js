/**
 * Снимок без обрезки и без потери старых данных.
 *
 * Две проверки:
 *   1) сервер отдаёт ВСЮ базу постранично (раньше стоял LIMIT 20000 и старые
 *      продажи отрезались — а клиент заменял ими коллекции);
 *   2) клиент сливает снимок, а не заменяет: записи, которых нет в снимке,
 *      остаются; локальная более новая версия не перетирается серверной.
 *
 * Запуск: node test/snapshot-safety.js  (нужен собранный dist)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

(async () => {
  const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
  const modPath = path.join(os.tmpdir(), 'pos-worker-boot-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, workerSrc + '\nexport { handleBootstrap };\n');
  const { handleBootstrap } = await import('file://' + modPath);

  /* ---------- 1. Сервер: страницы без потерь и повторов ---------- */
  console.log('1. Сервер: постраничный снимок');
  const TOTAL = 2500;
  const rows = [];
  for (let i = 0; i < TOTAL; i++) {
    rows.push({
      id: 'sale-' + String(i).padStart(5, '0'),
      updated_at: 1796000000000 + i,
      data: JSON.stringify({ id: 'sale-' + String(i).padStart(5, '0'), total: 100 + i, updatedAt: 1796000000000 + i, pointId: 'p1' })
    });
  }
  function makeDb() {
    return {
      prepare(sql) {
        const api = {
          bind: function () { api.args = Array.prototype.slice.call(arguments); return api; },
          args: [],
          all: async () => {
            if (!/WHERE collection = \?/.test(sql)) return { results: [] };
            const a = api.args;
            const collection = a[0];
            if (collection !== 'sales') return { results: [] };
            let list = rows;
            if (a.length >= 4) {
              const after = Number(a[1]);
              const afterId = String(a[3]);
              list = rows.filter((r) => r.updated_at > after || (r.updated_at === after && r.id > afterId));
            }
            const limit = Number(a[a.length - 1]);
            return { results: list.slice(0, limit) };
          },
          first: async () => ({ n: 1 }),
          run: async () => ({})
        };
        return api;
      },
      batch: async () => ({})
    };
  }
  const actor = { id: 'u1', role: 'admin', fullName: 'Админ', pointIds: ['p1'] };
  const env = { DB: makeDb() };

  const head = await (await handleBootstrap(env, actor, new URL('https://x/api/bootstrap'))).json();
  check('без параметров — список коллекций', head.paged === true && Array.isArray(head.collections) && head.collections.indexOf('sales') !== -1);

  let after = 0, afterId = '', seen = [], pages = 0;
  while (true) {
    const url = new URL('https://x/api/bootstrap?collection=sales&limit=500' +
      (after ? '&after=' + after + '&afterId=' + encodeURIComponent(afterId) : ''));
    const page = await (await handleBootstrap(env, actor, url)).json();
    pages++;
    const chunk = (page.changes && page.changes.sales) || [];
    seen = seen.concat(chunk.map((r) => r.id));
    if (!page.hasMore) break;
    after = page.next.after;
    afterId = page.next.afterId;
    if (pages > 50) break;
  }
  check('страниц больше одной', pages > 1, 'страниц: ' + pages);
  check('получены ВСЕ записи, ничего не отрезано', seen.length === TOTAL, 'получено: ' + seen.length + ' из ' + TOTAL);
  check('нет повторов', new Set(seen).size === seen.length);
  check('порядок сохранён', seen[0] === 'sale-00000' && seen[seen.length - 1] === 'sale-02499');

  /* ---------- 2. Клиент: слияние, а не замена ---------- */
  console.log('\n2. Клиент: снимок не стирает данные');
  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
  const now = Date.now();

  // локально: старая продажа, которой НЕТ на сервере; своя более новая правка; обычная запись
  const db = {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }],
    users: [{ id: 'u1', username: 'admin', fullName: 'Админ', role: 'admin', pointIds: ['p1'], pass: 'pbkdf2$own' }],
    categories: [], products: [],
    sales: [
      { id: 'old-local', total: 1000, pointId: 'p1', createdAt: now - 40 * 86400000, updatedAt: now - 40 * 86400000 },
      { id: 'mine-newer', total: 2000, pointId: 'p1', createdAt: now - 86400000, updatedAt: now },
      { id: 'same', total: 3000, pointId: 'p1', createdAt: now - 86400000, updatedAt: now - 1000 }
    ],
    stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS Контроль', importedRanges: [] },
    session: { userId: 'u1', at: now }
  };

  const serverSales = [
    { id: 'same', total: 3000, pointId: 'p1', createdAt: now - 86400000, updatedAt: now - 1000 },
    { id: 'server-old', total: 1500, pointId: 'p1', createdAt: now - 30 * 86400000, updatedAt: now - 30 * 86400000 },
    { id: 'mine-newer', total: 2000, pointId: 'p1', createdAt: now - 86400000, updatedAt: now - 5000 }
  ];

  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/dashboard',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.localStorage.setItem('poskontrol_server', JSON.stringify({ url: 'https://pos.example.workers.dev', token: 'test-token', autoSync: false }));
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {};
      w.fetch = async (url) => {
        const u = String(url);
        const body = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
        if (u.indexOf('/api/bootstrap') === -1) return body({ ok: true, v: 1, d: 0, changes: {}, deletions: {}, accepted: {} });
        if (u.indexOf('collection=') === -1) {
          return body({ ok: true, paged: true, limit: 500, collections: ['sales', 'users'], serverTime: now });
        }
        if (u.indexOf('collection=sales') !== -1) {
          return body({ ok: true, collection: 'sales', hasMore: false, next: null, serverTime: now, changes: { sales: serverSales } });
        }
        if (u.indexOf('collection=users') !== -1) {
          return body({ ok: true, collection: 'users', hasMore: false, next: null, serverTime: now,
            changes: { users: [{ id: 'u1', username: 'admin', fullName: 'Админ', role: 'admin', pointIds: ['p1'], updatedAt: now - 1000 }] } });
        }
        return body({ ok: true, collection: 'x', hasMore: false, next: null, changes: {} });
      };
    }
  });
  const w = dom.window;
  await new Promise((r) => setTimeout(r, 1600));

  const api = w.POS_API;
  check('модуль связи загрузился', !!(api && api.applyServerSnapshot));

  const result = await api.applyServerSnapshot();
  const sales = w.DB.sales || [];
  const ids = sales.map((s) => s.id);

  check('снимок применился', !!result && !!result.report);
  check('запись, которой нет в снимке, осталась', ids.indexOf('old-local') !== -1, ids.join(','));
  check('серверная запись добавилась', ids.indexOf('server-old') !== -1);
  check('локальная более новая версия не перетёрта',
    (sales.find((s) => s.id === 'mine-newer') || {}).total === 2000 && (sales.find((s) => s.id === 'mine-newer') || {}).updatedAt === now);
  check('совпадающая запись не задвоилась', ids.filter((id) => id === 'same').length === 1);
  check('количество записей не уменьшилось', sales.length >= 4, 'стало: ' + sales.length);
  check('пароль не потерялся', ((w.DB.users.find((u) => u.id === 'u1') || {}).pass || '') === 'pbkdf2$own');
  const versions = ((w.DB._sync || {}).versions || {}).sales || {};
  check('серверные записи помечены как синхронизированные',
    !!versions['server-old'] && !!versions['same'], Object.keys(versions).join(','));
  check('своя более новая запись осталась в очереди на отправку',
    !versions['mine-newer'] && !versions['old-local']);

  /* ---------- 3. Один битый ответ не должен ничего менять ---------- */
  console.log('\n3. Ошибка сети посреди снимка');
  const before = JSON.stringify(w.DB.sales.map((s) => s.id).sort());
  w.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('/api/bootstrap') === -1) return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    if (u.indexOf('collection=') === -1) return { ok: true, status: 200, json: async () => ({ ok: true, paged: true, collections: ['sales'], limit: 500 }) };
    throw new Error('сеть пропала');
  };
  let threw = false;
  try { await api.applyServerSnapshot(); } catch (e) { threw = true; }
  const afterFail = JSON.stringify(w.DB.sales.map((s) => s.id).sort());
  check('ошибка снимка не меняет данные', threw && afterFail === before);

  try { w.close(); } catch (e) { /* ignore */ }
  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
