/**
 * Тариф Cloudflare Workers Paid: лимиты D1 считаются за месяц.
 *
 * Проверяем три вещи:
 *   1) сервер отдаёт месячный расход и месячные лимиты (и считает месяц
 *      из дневных записей, если помесячный счётчик появился только сейчас);
 *   2) «Вечернее окно» показывает запас, а не дневную квоту Free;
 *   3) предохранители чтений на устройстве не мешают вечерней синхронизации.
 *
 * Запуск: node test/budget-paid.js  (нужен собранный dist)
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

const workerPath = path.join(__dirname, '..', 'cloudflare', 'worker.js');
const workerSrc = fs.readFileSync(workerPath, 'utf8');

/* ---------- 1. Сервер считает месяц ---------- */
(async () => {
  console.log('1. Сервер: месячный расход и лимиты Paid');

  // поддельная база: есть только дневные записи, помесячной ещё нет
  const now = new Date();
  const ym = now.toISOString().slice(0, 7);
  const dayShift = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

  function makeDb(rows, opts) {
    const options = opts || {};
    const written = [];
    return {
      written,
      prepare(sql) {
        const api = {
          args: [],
          bind() { api.args = Array.prototype.slice.call(arguments); return api; },
          first: async () => {
            if (!/FROM meta WHERE key = \?/.test(sql)) return null;
            const key = api.args[0];
            const row = rows.filter((r) => r.key === key)[0];
            return row ? { key: row.key, value: row.value } : null;
          },
          all: async () => {
            if (!/FROM meta/.test(sql)) return { results: [] };
            return { results: rows.slice() };
          },
          run: async () => { written.push(sql); return {}; }
        };
        return api;
      },
      batch: async (stmts) => {
        stmts.forEach((s) => written.push(s.sql || ''));
        return stmts.map(() => ({ success: true }));
      }
    };
  }

  const modPath = path.join(os.tmpdir(), 'pos-worker-budget-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, workerSrc + '\nexport { handleBudget, monthUsageKey, nextMonthResetAt, monthUsage };\n');
  const mod = await import('file://' + modPath);

  // а) помесячного счётчика нет — складываем дни текущего месяца
  const rows = [
    { key: 'usage:' + dayShift(0), value: JSON.stringify({ r: 40000, w: 500 }) },
    { key: 'usage:' + dayShift(1), value: JSON.stringify({ r: 35000, w: 400 }) },
    { key: 'usage:' + dayShift(2), value: JSON.stringify({ r: 45000, w: 600 }) },
    // прошлый месяц — не должен попасть в сумму
    { key: 'usage:2020-01-15', value: JSON.stringify({ r: 999999, w: 9999 }) }
  ];
  let res = await (await mod.handleBudget({ DB: makeDb(rows) })).json();
  check('тариф помечен как Paid', res.plan === 'paid', res.plan + ' / ' + res.planName);
  check('месяц собран из дневных записей', res.month.from === 'days', res.month.from);
  check('сумма только за этот месяц', res.month.reads === 120000, 'прочитано: ' + res.month.reads);
  check('записи тоже суммируются', res.month.writes === 1500, 'записано: ' + res.month.writes);
  check('месячный лимит — 25 млрд', res.limits.monthlyReads === 25000000000);
  check('лимит записей — 50 млн', res.limits.monthlyWrites === 50000000);
  check('дневные лимиты Free остались для сравнения',
    res.limits.freeDailyReads === 5000000 && res.limits.freeDailyWrites === 100000);
  check('сброс — первое число следующего месяца',
    res.resetAt === mod.nextMonthResetAt(Date.now()) && res.resetAt > Date.now(),
    new Date(res.resetAt).toISOString());

  // б) помесячный счётчик есть — берём его
  const expectedMonth = mod.monthUsageKey(Date.now());
  rows.push({ key: expectedMonth, value: JSON.stringify({ r: 500000, w: 3000 }) });
  res = await (await mod.handleBudget({ DB: makeDb(rows) })).json();
  check('берётся помесячный счётчик', res.month.from === 'month' && res.month.reads === 500000,
    res.month.from + ': ' + res.month.reads);

  // в) счётчик пишется и за день, и за месяц
  const db = makeDb([]);
  const src = workerSrc;
  const flush = src.slice(src.indexOf('function flushUsage'), src.indexOf('async function monthUsage'));
  check('в счётчик пишутся оба ключа', /usageKey\(now\), monthUsageKey\(now\)/.test(flush));
  check('счётчик дожидается ответа (waitUntil)', /ctx\.waitUntil/.test(flush));

  /* ---------- 2. Приложение: «Вечернее окно» ---------- */
  console.log('\n2. Приложение: расход по месяцу');

  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
  const nowMs = Date.now();
  const dayStart = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();

  const appDb = {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }],
    users: [{ id: 'u1', username: 'admin', fullName: 'Владелец', role: 'admin', pointIds: ['p1'], pass: 'pbkdf2$x' }],
    categories: [], products: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    sales: [{ id: 's1', total: 1000, pointId: 'p1', createdAt: dayStart + 3600000 }],
    dayCopies: [], backups: [],
    settings: { companyName: 'POS Контроль', importedRanges: [] },
    session: { userId: 'u1', at: nowMs }
  };

  async function boot(budget) {
    const dom = new JSDOM(html, {
      url: 'https://pos.test/#/check',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(appDb));
        w.localStorage.setItem('poskontrol_server', JSON.stringify({ url: 'https://pos.example.workers.dev', token: 't', autoSync: false }));
        w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
        w.scrollTo = () => {};
        w.fetch = async (url) => {
          const u = String(url);
          const body = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
          if (u.indexOf('/api/revenue') !== -1) return body({ ok: true, points: { p1: { pointId: 'p1', count: 1, total: 1000 } } });
          if (u.indexOf('/api/budget') !== -1) return body(budget);
          return body({ ok: true, points: {}, changes: {}, deletions: {}, accepted: {} });
        };
      }
    });
    await new Promise((r) => setTimeout(r, 1400));
    return dom.window;
  }

  function paidBudget(monthReads, todayReads) {
    return {
      ok: true, plan: 'paid', date: '2026-11-26',
      reads: todayReads || 1234, writes: 56,
      month: { key: 'usage:m:2026-11', reads: monthReads, writes: 123456, from: 'month' },
      limits: { monthlyReads: 25000000000, monthlyWrites: 50000000, freeDailyReads: 5000000, freeDailyWrites: 100000 },
      resetAt: nowMs + 86400000 * 4, resetAtDay: dayStart + 86400000
    };
  }

  {
    const w = await boot(paidBudget(2476800));
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const line = items.find((i) => i.title.indexOf('Лимит базы') === 0);
    check('строка про лимит говорит о тарифе Paid', !!line && /Paid/.test(line.title), line && line.title);
    check('виден расход за месяц', !!line && /2[\s\u00a0]?476[\s\u00a0]?800/.test(line.detail), line && line.detail);
    check('виден лимит 25 млрд', !!line && /25 млрд/.test(line.detail));
    check('виден запас в разах', !!line && /запас ~/.test(line.detail));
    check('уровень — «всё в порядке»', !!line && line.level === 'ok');
    w.close();
  }

  {
    const w = await boot(paidBudget(24000000000));
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const line = items.find((i) => i.title.indexOf('Месячный лимит базы почти исчерпан') === 0);
    check('96% месяца — тревога', !!line && line.level === 'error', line && line.title);
    check('сказано, что работа продолжается', !!line && /продолжается|уйдут сами/i.test(line.hint), line && line.hint);
    w.close();
  }

  {
    // старый сервер без месячных полей — считаем по-старому
    const w = await boot({ ok: true, reads: 143000, writes: 1200, limits: { freeDailyReads: 5000000 }, resetAt: nowMs + 3600000 });
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const line = items.find((i) => i.title.indexOf('Лимит базы') === 0);
    check('старый сервер — показывает дневной процент', !!line && /дневного лимита/.test(line.detail), line && line.detail);
    w.close();
  }

  /* ---------- 3. Предохранители чтений ---------- */
  console.log('\n3. Автосинхронизация не встаёт вечером');
  {
    const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8');
    const soft = Number((api.match(/READ_SOFT_LIMIT = (\d+)/) || [])[1]);
    const hard = Number((api.match(/READ_HARD_LIMIT = (\d+)/) || [])[1]);
    check('мягкий порог поднят до 500 тыс. строк', soft === 500000, String(soft));
    check('жёсткий порог поднят до 2 млн строк', hard === 2000000, String(hard));
    check('обычный день устройства далеко ниже порога', 2000 < soft / 100);
    check('даже 42 устройства не пробьют месячный лимит',
      42 * hard * 30 < 25000000000, (42 * hard * 30).toLocaleString('ru-RU') + ' строк/мес');
  }

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
