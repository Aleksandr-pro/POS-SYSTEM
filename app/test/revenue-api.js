/**
 * Серверный расчёт выручки по точкам для сверки в разделе «Проверка».
 * GET /api/revenue?from=<мс>&to=<мс>
 *
 * Проверяем: защиту запроса, границы периода, разбор сумм, скрытие чужих
 * точек от продавца и понятный ответ при дневном лимите D1.
 * База подменена заглушкой — сеть и Cloudflare не нужны.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let okCount = 0, failCount = 0;
function ok(name, cond, extra) {
  if (cond) { okCount++; console.log('  ✓', name); }
  else { failCount++; console.log('  ✗', name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra))); }
}

const DAY = 86400000;

function makeEnv(rows, opts) {
  const calls = [];
  const options = opts || {};
  const db = {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async all() {
          calls.push({ sql: sql, args: args });
          if (options.fail) throw new Error(options.fail);
          return { results: rows };
        },
        async first() { return null; },
        async run() { return { success: true }; }
      };
    }
  };
  return { env: { DB: db, JWT_SECRET: 'secret-for-tests' }, calls: calls };
}

function call(worker, env, url) {
  return worker.fetch(new Request(url), env);
}

(async () => {
  const workerPath = path.join(__dirname, '..', 'cloudflare', 'worker.js');
  const src = fs.readFileSync(workerPath, 'utf8');
  const modPath = path.join(os.tmpdir(), 'pos-worker-revenue-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { handleRevenue };\n');
  const mod = await import('file://' + modPath);
  const handleRevenue = mod.handleRevenue;

  const from = new Date(2026, 11, 16, 0, 0, 0, 0).getTime();
  const to = from + DAY;
  const admin = { id: 'u-a', role: 'admin' };
  const seller = { id: 'u-s', role: 'seller', pointIds: ['p1'] };
  const newbie = { id: 'u-n', role: 'seller', pointIds: [] };

  const rows = [
    { pointId: 'p1', n: 3, total: 15000, cash: 5000, qr: 7000, mixed: 3000, last: 111, newest: 222 },
    { pointId: 'p2', n: 1, total: 2000.555, cash: 2000.555, qr: 0, mixed: 0, last: 333, newest: 444 },
    { pointId: null, n: 1, total: 700, cash: 700, qr: 0, mixed: 0, last: 1, newest: 2 }
  ];

  console.log('\n1. Роутер и защита');
  {
    const bad = makeEnv(rows);
    const res = await call(mod.default, bad.env, 'https://x.workers.dev/api/revenue?from=' + from + '&to=' + to);
    ok('без ключа доступа — 401', res.status === 401, res.status);
  }

  console.log('\n2. Границы периода');
  {
    const { env } = makeEnv(rows);
    const noParams = await handleRevenue(env, admin, new URL('https://x.workers.dev/api/revenue'));
    ok('без from/to — 400', noParams.status === 400, noParams.status);
    const inverted = await handleRevenue(env, admin, new URL('https://x.workers.dev/api/revenue?from=' + to + '&to=' + from));
    ok('перевёрнутый период — 400', inverted.status === 400);
    const long = await handleRevenue(env, admin, new URL('https://x.workers.dev/api/revenue?from=' + from + '&to=' + (from + 9 * DAY)));
    ok('период больше 8 дней — 400', long.status === 400);
  }

  console.log('\n3. Расчёт по точкам');
  {
    const { env, calls } = makeEnv(rows);
    const res = await handleRevenue(env, admin, new URL('https://x.workers.dev/api/revenue?from=' + from + '&to=' + to));
    const data = await res.json();
    ok('ответ 200', res.status === 200);
    ok('три группы (две точки + без точки)', Object.keys(data.points).length === 3, Object.keys(data.points));
    ok('Керуен: 15 000 ₸ и 3 чека', data.points.p1.total === 15000 && data.points.p1.count === 3, data.points.p1);
    ok('разбивка оплаты сохранена', data.points.p1.cash === 5000 && data.points.p1.qr === 7000 && data.points.p1.mixed === 3000);
    ok('дробные суммы округлены до копеек', data.points.p2.total === 2000.56, data.points.p2.total);
    ok('чек без точки не теряется', data.points.none && data.points.none.pointId === null && data.points.none.total === 700);
    ok('период вернулся в ответе', data.from === from && data.to === to);
    ok('в SQL есть фильтр по коллекции sales', /collection='sales'/.test(calls[0].sql));
    ok('в SQL есть фильтр по дате чека', /json_extract\(data,'\$\.createdAt'\)/.test(calls[0].sql) && calls[0].args[0] === from && calls[0].args[1] === to);
    ok('удалённые записи не считаются', /deleted_at IS NULL/.test(calls[0].sql));
    ok('группировка по точке', /GROUP BY pointId/.test(calls[0].sql));
  }

  console.log('\n4. Права продавца');
  {
    const { env } = makeEnv(rows);
    const res = await handleRevenue(env, seller, new URL('https://x.workers.dev/api/revenue?from=' + from + '&to=' + to));
    const data = await res.json();
    ok('продавец видит только свою точку', Object.keys(data.points).join(',') === 'p1', Object.keys(data.points));
    const none = await handleRevenue(env, newbie, new URL('https://x.workers.dev/api/revenue?from=' + from + '&to=' + to));
    const noneData = await none.json();
    ok('продавец без точек не видит ничего', Object.keys(noneData.points).length === 0, Object.keys(noneData.points));
    ok('пустой ответ всё равно ok', noneData.ok === true);
  }

  console.log('\n5. Дневной лимит базы');
  {
    const { env } = makeEnv([], { fail: 'D1_ERROR: too many requests, exceeded daily row limit' });
    const res = await handleRevenue(env, admin, new URL('https://x.workers.dev/api/revenue?from=' + from + '&to=' + to));
    const data = await res.json();
    ok('лимит — это 503, а не поломка', res.status === 503, res.status);
    ok('код db-quota, чтобы приложение не долбило сервер', data.code === 'db-quota', data.code);
    ok('сказано, когда сброс лимита', typeof data.resetAt === 'number' && data.resetAt > Date.now());
    ok('приложение получит понятный текст', /лимит/i.test(data.error), data.error);
  }

  console.log('\n6. В сборку клиента встроен адрес');
  {
    const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8');
    ok('api.js умеет revenueRange', api.indexOf('function revenueRange') !== -1);
    ok('адрес /api/revenue прокинут наружу', api.indexOf('revenueRange: revenueRange') !== -1);
    ok('в воркере есть маршрут', src.indexOf("path === '/api/revenue'") !== -1);
  }

  fs.unlinkSync(modPath);
  console.log('\n=== Итог: ' + okCount + ' успешно, ' + failCount + ' с ошибками ===');
  if (failCount) process.exit(1);
})();
