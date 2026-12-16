/**
 * «Вечернее окно»: админ в 18:00–03:00 должен видеть, что у него ВСЁ.
 *
 * Проверяем три строки, которые он читает:
 *   • копия дня (устройство против сервера);
 *   • расход лимита базы;
 *   • очередь отправки и время синхронизации.
 *
 * Запуск: node test/evening-window.js  (нужен собранный dist)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
const now = Date.now();
const dayStart = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();

function makeDb(sales) {
  return {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Sky' }],
    users: [{ id: 'u1', username: 'admin', fullName: 'Владелец', role: 'admin', pointIds: ['p1', 'p2'], pass: 'pbkdf2$x' }],
    categories: [], products: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    sales: sales,
    settings: { companyName: 'POS Контроль', importedRanges: [] },
    session: { userId: 'u1', at: now }
  };
}

function sale(id, pointId, total, at) {
  return { id: id, total: total, pointId: pointId, payment: 'cash', createdAt: at, updatedAt: at, items: [{ name: 'Товар', qty: 1, price: total }] };
}

async function boot(db, revenue, budget) {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/check',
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
        if (u.indexOf('/api/revenue') !== -1) return body(revenue);
        if (u.indexOf('/api/budget') !== -1) return body(budget);
        return body({ ok: true, changes: {}, deletions: {}, accepted: {}, v: 1, d: 0 });
      };
    }
  });
  await new Promise((r) => setTimeout(r, 1500));
  return dom.window;
}

function itemsOf(w) {
  return w.PosSelfCheck && w.PosSelfCheck.run(w.currentUser()) ? null : null;
}

(async () => {
  const revenueFull = { ok: true, points: {
    p1: { pointId: 'p1', count: 2, total: 3000, cash: 3000, qr: 0 },
    p2: { pointId: 'p2', count: 1, total: 5000, cash: 0, qr: 5000 }
  } };
  const budgetOk = { ok: true, reads: 143000, writes: 1200, limits: { freeDailyReads: 5000000, freeDailyWrites: 700000 }, resetAt: now + 3600000 };

  /* ---------- 1. Копия дня полная ---------- */
  console.log('1. Копия дня полная');
  {
    const sales = [sale('a1', 'p1', 1000, dayStart + 3600000), sale('a2', 'p1', 2000, dayStart + 7200000), sale('a3', 'p2', 5000, dayStart + 9000000)];
    const w = await boot(makeDb(sales), revenueFull, budgetOk);
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const full = items.find((it) => it.title === 'Копия дня полная');
    check('«Копия дня полная» есть', !!full, items.map((i) => i.title).join(' | '));
    check('в строке видны чеки и сумма', !!full && full.detail.indexOf('3') !== -1 && full.detail.indexOf('8 000') !== -1, full && full.detail);

    const limit = items.find((it) => it.title === 'Лимит базы');
    check('расход лимита показан', !!limit && limit.detail.indexOf('2.9') !== -1, limit && limit.detail);
    check('очередь отправки показана', items.some((it) =>
      it.title.indexOf('Очередь отправки') === 0 || it.title.indexOf('Не отправлено записей') === 0));
    w.close();
  }

  /* ---------- 2. Копия дня неполная ---------- */
  console.log('\n2. Копия дня неполная');
  {
    const sales = [sale('a1', 'p1', 1000, dayStart + 3600000)];
    const w = await boot(makeDb(sales), revenueFull, budgetOk);
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const bad = items.find((it) => it.title === 'Копия дня неполная');
    check('видно, что копия неполная', !!bad);
    check('сказано, что нажать', !!bad && /Обновить данные/.test(bad.hint), bad && bad.hint);
    check('причина помечена как предупреждение', !!bad && bad.level === 'warn');
    w.close();
  }

  /* ---------- 3. Лимит почти исчерпан ---------- */
  console.log('\n3. Лимит почти исчерпан');
  {
    const sales = [sale('a1', 'p1', 1000, dayStart + 3600000)];
    const budgetHard = { ok: true, reads: 4300000, writes: 90000, limits: { freeDailyReads: 5000000, freeDailyWrites: 100000 }, resetAt: now + 3600000 };
    const w = await boot(makeDb(sales), { ok: true, points: {} }, budgetHard);
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const hard = items.find((it) => it.title.indexOf('Лимит базы почти исчерпан') === 0);
    check('видно, что лимит почти исчерпан', !!hard, items.map((i) => i.title).join(' | '));
    check('сказано, что работа продолжается', !!hard && /продолжается|уйдут сами/i.test(hard.hint), hard && hard.hint);
    w.close();
  }

  /* ---------- 4. Нет сервера — работаем локально ---------- */
  console.log('\n4. Без сервера');
  {
    const db = makeDb([sale('a1', 'p1', 1000, dayStart + 3600000)]);
    db.users[0].pass = 'pbkdf2$x';
    const dom = new JSDOM(html, {
      url: 'https://pos.test/#/check', runScripts: 'dangerously', pretendToBeVisual: true,
      virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
        w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
        w.scrollTo = () => {};
        w.fetch = () => Promise.reject(new Error('offline'));
      }
    });
    await new Promise((r) => setTimeout(r, 1500));
    const w = dom.window;
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const local = items.find((it) => it.title.indexOf('Копия дня только на этом устройстве') === 0);
    check('без сервера показывает локальную копию', !!local, items.map((i) => i.title).join(' | '));
    check('в строке есть число чеков', !!local && local.detail.indexOf('1') !== -1, local && local.detail);
    w.close();
  }

  /* ---------- 5. Страница «Проверка» содержит группу ---------- */
  console.log('\n5. Раздел «Проверка»');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages-check.js'), 'utf8');
    check('в «Проверке» есть вечернее окно', /checkEvening/.test(src));
    check('вечернее окно подмешивается в список', /eveningItems/.test(src));
    const selfcheck = fs.readFileSync(path.join(__dirname, '..', 'src', 'selfcheck.js'), 'utf8');
    check('группа называется «Вечернее окно»', /'Вечернее окно'/.test(selfcheck));
    check('окно проверяется автоматически при открытии', /checkEvening\(user\)/.test(require('fs').readFileSync(path.join(__dirname, '..', 'src', 'pages-check.js'), 'utf8')));
  }

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
