/**
 * Отправка тяжёлой очереди не должна вешать окно.
 *
 * Что было: в `trimChanges` на каждый отложенный чек отправка сериализовалась
 * заново целиком, да ещё и каждая запись отдельно — двойная квадратичная
 * работа. Сотня чеков с фото (60 КБ) занимала ~2 с на один проход, полторы
 * сотни — уже больше десяти секунд; автосинхронизация запускается после
 * каждого сохранения, поэтому ноутбук «вставал» при работе в программе.
 *
 * Проверяем:
 *  1. один проход отправки по 100 чекам с фото укладывается в 800 мс;
 *  2. тело запроса не превышает лимит 500 000 символов (+ небольшой запас);
 *  3. очередь всё равно уходит полностью — ничего не потеряно;
 *  4. сами продажи остаются на устройстве.
 *
 * Запуск: cd app && node test/sync-heavy.js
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let ok = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

const PHOTO = 'data:image/jpeg;base64,' + 'A'.repeat(60000);   // ~60 КБ, как сжатый чек
const LIMIT = 500000;
const PASS_BUDGET_MS = 800;

function makeFetch(calls) {
  return async function fetchFake(url, opts) {
    const full = String(url).replace(/^https?:\/\/[^/]+/, '');
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    let payload = { ok: true };

    if (full.indexOf('/api/photo') === 0) {
      payload = { ok: true, url: 'https://cdn.test/p/' + Math.random().toString(36).slice(2) + '.jpg' };
    } else if (full.indexOf('/api/ping') === 0) {
      payload = { ok: true, v: 8, d: 8, collections: {} };
    } else if (full.indexOf('/api/budget') === 0) {
      payload = {
        ok: true, plan: 'paid', reads: 0, writes: 0, month: { reads: 0, writes: 0 },
        limits: { monthlyReads: 1e9, monthlyWrites: 1e9 }, resetAt: Date.now() + 86400000
      };
    } else if (full.indexOf('/api/sync') === 0) {
      const accepted = {};
      Object.keys((body && body.changes) || {}).forEach((col) => {
        accepted[col] = body.changes[col].map((r) => r.id);
      });
      if (body && body.mode === 'push') {
        payload = {
          ok: true, mode: 'push', cursor: Date.now(), changes: {}, deletions: {}, hasMore: false,
          accepted, rejected: {}, written: 0, version: { v: 8, d: 8 }
        };
      } else {
        payload = {
          ok: true, cursor: Date.now(), changes: {}, deletions: {}, hasMore: false,
          accepted, rejected: {}, written: 0, version: { v: 8, d: 8 }
        };
      }
      // записываем все проходы: догон фото идёт в обычном режиме, а не в push
      calls.push({
        len: (opts && opts.body ? opts.body.length : 0),
        sales: (accepted.sales || []).length,
        ids: accepted.sales || []
      });
    }
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => payload,
      text: async () => JSON.stringify(payload)
    };
  };
}

function boot(fetchFake) {
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Напитки' }],
    products: [{ id: 'pr1', name: 'Кола', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const cfg = {
    url: 'https://pos-system.my-tt-accaunt235.workers.dev',
    token: 'test-token', user: { id: 'u_a' }, autoSync: false, readOnly: false,
    lastSync: 0, lastPullAt: Date.now(), deviceId: 'dev-test', pullEvery: 7200000
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.localStorage.setItem('poskontrol_server', JSON.stringify(cfg));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.scrollTo = () => {};
      w.fetch = fetchFake;
    }
  });
  return dom.window;
}

(async () => {
  console.log('Отправка тяжёлой очереди (100 чеков с фото)');
  const calls = [];
  const w = boot(makeFetch(calls));
  await wait(2500);

  const N = 100;
  const now = Date.now();
  for (let i = 0; i < N; i++) {
    w.DB.sales.push({
      id: 'loc' + i, code: 'L' + i, userId: 'u_a', userName: 'Владелец', pointId: 'p1', pointName: 'Керуен',
      total: 500, payment: 'cash', receipt: PHOTO, createdAt: now, updatedAt: now,
      items: [{ productId: 'pr1', name: 'Кола', price: 500, qty: 1 }]
    });
  }
  const pendingBefore = w.POS_API.pendingCount();
  check('очередь на отправку собралась', pendingBefore >= N, 'записей: ' + pendingBefore);

  let slowest = 0;
  let biggest = 0;
  const sentIds = new Set();
  const drain = () => {
    calls.splice(0).forEach((c) => {
      biggest = Math.max(biggest, c.len);
      (c.ids || []).forEach((id) => sentIds.add(id));
    });
  };
  for (let pass = 0; pass < 30 && w.POS_API.pendingCount() > 0; pass++) {
    const started = Date.now();
    await w.POS_API.syncNow({ silent: true, manual: true, push: true });
    slowest = Math.max(slowest, Date.now() - started);
    drain();
    await wait(200);
  }
  // фоновая синхронизация приложения могла добить очередь сама — досчитываем
  await wait(2500);
  drain();
  const sentSales = sentIds.size;

  check('один проход отправки не замирает', slowest < PASS_BUDGET_MS, 'самый долгий ' + slowest + ' мс, бюджет ' + PASS_BUDGET_MS + ' мс');
  check('тело запроса в пределах лимита', biggest <= LIMIT + 20000, Math.round(biggest / 1024) + ' КБ');
  check('все продажи ушли на сервер', sentSales === N, 'отправлено записей: ' + sentSales + ' из ' + N);
  check('очередь пуста', w.POS_API.pendingCount() === 0, 'в очереди: ' + w.POS_API.pendingCount());
  check('продажи остались на устройстве', w.DB.sales.length === N, 'в базе: ' + w.DB.sales.length);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
