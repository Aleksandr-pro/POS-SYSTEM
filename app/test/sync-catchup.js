/**
 * Догон данных с сервера: порциями по 200 строк, но до конца.
 *
 * Сервер отдаёт записи страницами (PULL_LIMIT = 200). Пока приложение после
 * ответа «есть ещё» просило следующую страницу в режиме «только отправка»,
 * догон обрывался на первой порции: устройство показывало часть базы, а
 * «Обновить данные» не приносило ничего, потому что снова читало начало.
 *
 * Проверяем ровно это — на сервере-двойнике с той же логикой пейджинга:
 *  1. старт с непустой базой забирает ВСЮ базу, а не первую пачку;
 *  2. при старте с готовым курсором база не перечитывается с нуля;
 *  3. за один проход не больше MAX_PULL_PAGES страниц — остальное следующим;
 *  4. кнопка «Обновить данные» на полной базе честно говорит, что нового нет;
 *  5. открытый список обновляется сам после синхронизации, без перезахода.
 *
 * Запуск: cd app && node test/sync-catchup.js
 * Коды выхода: 0 — всё сошлось, 1 — есть падения, 2 — нет сборки/зависимостей.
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
const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8');
const MAX_PULL_PAGES = Number((apiSrc.match(/MAX_PULL_PAGES = (\d+)/) || [])[1]) || 10;
const PULL_LIMIT = 200;
const SYNC_OVERLAP_MS = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const wait = ms => new Promise(r => setTimeout(r, ms));

/** Сервер-двойник: те же правила пейджинга, что в worker.js */
function makeServer(salesCount, options) {
  options = options || {};
  const T0 = Date.now();
  const STEP = Math.round((30 * DAY) / Math.max(1, salesCount));
  const records = [];
  const push = (collection, id, data, updated_at) => records.push({ collection, id, data, updated_at });

  push('points', 'p1', { id: 'p1', name: 'Керуен' }, T0 - 30 * DAY);
  push('points', 'p2', { id: 'p2', name: 'Sky' }, T0 - 30 * DAY + 1);
  push('categories', 'c1', { id: 'c1', name: 'Гипс' }, T0 - 30 * DAY + 2);
  push('products', 'pr1', { id: 'pr1', name: 'Фигурка', price: 1499, pointIds: ['p1'], createdAt: 1 }, T0 - 30 * DAY + 3);
  push('users', 'u_a', { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 }, T0 - 30 * DAY + 4);

  for (let i = 0; i < salesCount; i++) {
    const at = T0 - 30 * DAY + i * STEP;
    push('sales', 'srv_s' + i, {
      id: 'srv_s' + i, code: 'S' + i, userId: 'u_a', userName: 'Владелец', pointId: 'p1',
      total: 1000 + i, payment: 'cash', createdAt: at, updatedAt: at,
      items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 1000 + i }]
    }, at);
  }
  records.sort((a, b) => a.updated_at - b.updated_at);
  const sales = records.filter(r => r.collection === 'sales');
  const at = index => (sales[index] ? sales[index].updated_at : 0);

  const calls = [];
  const page = (since, only) => {
    const from = Math.max(0, since - SYNC_OVERLAP_MS);
    const list = records.filter(r => r.updated_at > from && (!only || only.indexOf(r.collection) !== -1));
    const slice = list.slice(0, PULL_LIMIT);
    const changes = {};
    let maxUpdated = since;
    slice.forEach(r => {
      (changes[r.collection] = changes[r.collection] || []).push(r.data);
      if (r.updated_at > maxUpdated) maxUpdated = r.updated_at;
    });
    return { changes, maxUpdated, hasMore: list.length >= PULL_LIMIT };
  };

  const fetch = async (url, opts) => {
    const full = String(url).replace(/^https?:\/\/[^/]+/, '');
    const query = full.split('?')[1] || '';
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    const q = new URLSearchParams(query);
    const call = { path: full.split('?')[0], query, body };
    calls.push(call);

    let payload;
    if (full.indexOf('/api/ping') === 0) {
      payload = {
        ok: true, v: 7, d: 7,
        collections: { sales: { v: 7, d: 7 }, products: { v: 7, d: 7 }, points: { v: 7, d: 7 }, categories: { v: 7, d: 7 }, users: { v: 7, d: 7 }, settings: { v: 7, d: 7 } }
      };
    } else if (full.indexOf('/api/budget') === 0) {
      payload = { ok: true, plan: 'paid', planName: 'Paid', reads: 100, writes: 10, month: { reads: 1000, writes: 10 }, limits: { monthlyReads: 25000000000, monthlyWrites: 50000000 }, resetAt: T0 + DAY };
    } else if (full.indexOf('/api/bootstrap') === 0) {
      const col = q.get('collection');
      if (!col) {
        payload = { ok: true, paged: true, collections: ['users', 'points', 'categories', 'products', 'sales', 'stock', 'supplies', 'expenses', 'time', 'stockChecks', 'saleChanges', 'settings'], limit: 500, serverTime: T0 };
      } else {
        const list = records.filter(r => r.collection === col);
        const after = Number(q.get('after')) || 0;
        const from = after ? list.findIndex(r => r.updated_at > after) : 0;
        const start = from === -1 ? list.length : from;
        const slice = list.slice(start, start + 500);
        const last = slice[slice.length - 1];
        const hasMore = start + 500 < list.length;
        payload = { ok: true, changes: { [col]: slice.map(r => r.data) }, hasMore, next: hasMore && last ? { after: last.updated_at, afterId: last.id } : null };
      }
    } else if (full.indexOf('/api/sync') === 0) {
      const since = Number(body && body.since) || 0;
      if (body && body.mode === 'push') {
        payload = { ok: true, mode: 'push', cursor: since, changes: {}, deletions: {}, hasMore: false, accepted: {}, rejected: {}, written: 0, version: { v: 7, d: 7 } };
      } else {
        const p = page(since, body && body.only);
        // «сломанный» сервер: всегда говорит «есть ещё», а курсор не двигает
        if (options.loopCursor) { p.hasMore = true; p.maxUpdated = since; }
        payload = {
          ok: true, cursor: Math.max(0, Math.max(p.maxUpdated, since) - 500), changes: p.changes,
          deletions: {}, hasMore: p.hasMore, accepted: {}, rejected: {}, written: 0, version: { v: 7, d: 7 }
        };
      }
    } else {
      payload = { ok: true };
    }
    call.resp = payload;
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => payload, text: async () => JSON.stringify(payload) };
  };

  return { records, sales, at, calls, fetch, T0 };
}

/** Запуск приложения с готовой локальной базой и настройками сервера */
function boot(server, opts) {
  opts = opts || {};
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 1499, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: Date.now() }
  };
  const preload = opts.preloadServer || 0;
  for (let i = 0; i < preload; i++) {
    if (opts.serverSales && opts.serverSales[i]) db.sales.push(JSON.parse(JSON.stringify(opts.serverSales[i].data)));
  }
  for (let i = 0; i < (opts.localSales || 0); i++) {
    db.sales.push({
      id: 'loc_s' + i, code: 'L' + i, userId: 'u_a', userName: 'Владелец', pointId: 'p1',
      total: 777, payment: 'cash', createdAt: Date.now() - 3600000, updatedAt: Date.now() - 3600000,
      items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 777 }]
    });
  }
  const cfg = {
    url: 'https://pos-system.my-tt-accaunt235.workers.dev',
    token: 'test-token', user: { id: 'u_a' }, autoSync: opts.autoSync !== false, readOnly: false,
    lastSync: opts.lastSync || 0, lastPullAt: opts.lastPullAt || 0, deviceId: 'dev-test',
    pullEvery: 2 * 60 * 60 * 1000
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.localStorage.setItem('poskontrol_server', JSON.stringify(cfg));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.scrollTo = () => {};
      w.fetch = server.fetch;
    }
  });
  return dom.window;
}

// приложение ещё грузится — до появления DB считаем, что записей нет
const safeEval = (w, code, fallback) => { try { const v = w.eval(code); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; } };
const srvCount = w => (safeEval(w, '(DB.sales||[]).map(s=>s.id)', []) || []).filter(id => String(id).indexOf('srv_s') === 0).length;
const allCount = w => safeEval(w, '(DB.sales || []).length', 0);
const ffCount = (w, id) => safeEval(w, '(DB.sales||[]).some(s=>s.id==="' + id + '")', false);

/** Ждём нужного состояния (в фоне идёт обычная синхронизация, «тишины» не бывает) */
async function waitFor(fn, limitMs, step) {
  const started = Date.now();
  while (Date.now() - started < (limitMs || 20000)) {
    if (fn()) return true;
    await wait(step || 150);
  }
  return fn();
}
const settle = () => wait(300);

(async () => {
  const results = [];
  const note = (name, ok) => results.push([name, !!ok]);

  // ---- 1. догон идёт страницами данных и доходит до конца ----
  // Автосинхронизацию выключаем и смотрим ТОЛЬКО свою цепочку запросов:
  // иначе фоновые проходы маскируют обрыв догона.
  {
    const server = makeServer(450);
    const w = boot(server, { localSales: 5, autoSync: false, lastSync: 0 });
    // ждём, пока приложение поднимется и стартовый проход успокоится
    await waitFor(() => srvCount(w) > 0, 15000);
    await wait(2500);

    const mark = server.calls.length;
    await w.POS_API.syncNow({ silent: true, manual: true, pull: true, full: true });
    await wait(3000);

    const chain = server.calls.slice(mark).filter(c => c.path === '/api/sync');
    const kinds = chain.map(c => (c.body && c.body.mode === 'push' ? 'push' : 'данные'));
    note('одно нажатие — это цепочка страниц данных, а не «страница + пустой пинг» (' + kinds.join(' → ') + ')',
      kinds.length >= 2 && kinds.slice(0, 2).every(k => k === 'данные'));

    await waitFor(() => srvCount(w) === 450, 20000);
    note('после догона на устройстве все 450 записей сервера', srvCount(w) === 450);
    note('свои 5 записей не потерялись', allCount(w) === 455);
    note('курсор стоит на конце базы', Number(w.POS_API.serverConfig().lastSync) >= server.at(440));
  }

  // ---- 2. старт с готовым курсором: не перечитываем базу с нуля ----
  {
    const server = makeServer(450);
    const w = boot(server, {
      localSales: 5, preloadServer: 300, serverSales: server.sales,
      lastSync: server.at(299), lastPullAt: Date.now()
    });
    await waitFor(() => srvCount(w) === 450);
    await wait(400);
    const firstData = server.calls.find(c => c.path === '/api/sync' && c.body && !c.body.mode && !c.body.only);
    note('старт с курсором: первый запрос продолжает с места, а не с нуля',
      firstData && Number(firstData.body.since) > 0);
    note('старт с курсором: дочитаны все 450 записей (было 300)', srvCount(w) === 450);
    note('старт с курсором: свои 5 записей целы', allCount(w) === 455);
  }

  // ---- 3. предохранитель: сломанный сервер не зацикливает догон ----
  {
    const server = makeServer(60, { loopCursor: true });
    const w = boot(server, { localSales: 5, lastSync: 0, autoSync: false });
    const pullCount = () => server.calls.filter(c => c.path === '/api/sync' && c.body && !c.body.mode).length;
    await waitFor(() => pullCount() >= 3, 10000);
    await wait(2000);
    await w.POS_API.syncNow({ silent: true, manual: true, pull: true, full: true }).catch(() => {});
    await wait(2500);
    const pulls = pullCount();
    note('догон останавливается, если курсор не двигается (запросов: ' + pulls + ')',
      pulls < MAX_PULL_PAGES * 2 + 6);
    note('приложение при этом живо и показывает данные', !!w.document.getElementById('pageRoot'));
  }

  // ---- 4. кнопка «Обновить данные» на полной базе честна ----
  {
    const server = makeServer(450);
    const w = boot(server, { localSales: 5 });
    await waitFor(() => srvCount(w) === 450);
    await wait(400);
    const before = allCount(w);
    const res = await w.POS_API.syncNow({ silent: true, full: true, pull: true, force: true, manual: true });
    await wait(2500);
    note('кнопка «Обновить данные»: новых нет — так и говорит (pulled = 0)',
      res && res.pulled === 0);
    note('кнопка «Обновить данные»: данные не задвоились и не потерялись', allCount(w) === before);
    note('кнопка «Обновить данные»: курсор остался на конце базы',
      Number(w.POS_API.serverConfig().lastSync) >= server.at(440));
  }

  // ---- 5. открытый список обновляется сам, без перезахода ----
  {
    const server = makeServer(50);
    const w = boot(server, { localSales: 5 });
    await waitFor(() => srvCount(w) === 40);
    w.location.hash = '#analytics';
    await wait(900);
    const beforeText = w.document.getElementById('pageRoot').textContent;
    // новая продажа на сервере и обычная синхронизация (не ручная)
    const at = Date.now();
    server.records.push({
      collection: 'sales', id: 'srv_new', updated_at: at,
      data: { id: 'srv_new', code: 'NEW', userId: 'u_a', userName: 'Владелец', pointId: 'p1', total: 4321, payment: 'cash', createdAt: at, updatedAt: at, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 4321 }] }
    });
    w.POS_API.saveServerConfig({ lastPullAt: 0 });
    await w.POS_API.syncNow({ silent: true, pull: true, manual: true });
    await wait(700);
    const pageEl = w.document.getElementById('pageRoot');
    const text = pageEl ? pageEl.textContent : '';
    const inDb = ffCount(w, 'srv_new');
    note('новая продажа дошла до устройства', inDb);
    const sold = t => { const m = String(t).match(/(\d+)\s*продаж/); return m ? Number(m[1]) : -1; };
    note('после синхронизации открытая «Аналитика» показывает новые данные (' +
      sold(beforeText) + ' → ' + sold(text) + ' продаж)',
      sold(text) === sold(beforeText) + 1);
  }

  let bad = 0;
  results.forEach(([name, ok]) => {
    if (!ok) bad++;
    console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})().catch(e => {
  console.error('Исключение в тесте:', e && e.stack || e);
  process.exit(3);
});
