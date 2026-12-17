/**
 * «Копия дня»: слепки в 17:30 / 21:00 / 23:30 и проверка «пропаж нет».
 *
 * Часть 1 — чистая логика (без браузера): цифры слепка, догон пропущенного
 * слота, отсутствие дублей, обнаружение исчезнувшего чека.
 * Часть 2 — в реальном приложении: строки в «Проверке» и кнопка «Копии дня».
 *
 * Запуск: node test/day-copy.js  (нужен собранный dist)
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM, VirtualConsole } = require('jsdom');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

/* ---------- окружение как в приложении ---------- */
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'day-copy.js'), 'utf8');

function sandbox(db) {
  const ctx = {
    DB: db,
    window: {},
    console,
    Date,
    Math,
    Number,
    JSON,
    setInterval: () => 1,
    clearInterval: () => {},
    startOfDay: (d) => { const x = new Date(d.getTime()); x.setHours(0, 0, 0, 0); return x.getTime(); },
    dayKey: (ms) => {
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    },
    saveDB: () => { ctx.saved = (ctx.saved || 0) + 1; }
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx;
}

function at(hour, minute, dayOffset) {
  const d = new Date();
  d.setDate(d.getDate() + (dayOffset || 0));
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

function sale(id, pointId, total, ms, cash, qr) {
  return {
    id, pointId, total, createdAt: ms, updatedAt: ms, userId: 'u1', userName: 'Продавец',
    cashAmount: cash === undefined ? total : cash,
    qrAmount: qr === undefined ? 0 : qr,
    items: [{ name: 'Товар', qty: 1, price: total }]
  };
}

function baseDb(sales) {
  return {
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Sky' }],
    users: [{ id: 'u1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'] }],
    sales: sales,
    dayCopies: []
  };
}

console.log('1. Цифры слепка совпадают с продажами');
{
  // ручной слепок берёт «как сейчас», поэтому продажи ставим в прошлое
  const dayStart = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
  const past = (minutesAgo) => Math.max(dayStart + 60000, Date.now() - minutesAgo * 60000);
  const sales = [
    sale('a', 'p1', 1000, past(180), 1000, 0),
    sale('b', 'p1', 2000, past(120), 0, 2000),
    sale('c', 'p2', 500, past(60), 500, 0),
    sale('d', 'p2', 9999, at(10, 0, -1), 9999, 0)   // вчерашняя — не должна попасть
  ];
  const ctx = sandbox(baseDb(sales));
  const copy = ctx.window.PosDayCopy.capture();
  check('чек считается один раз', copy.count === 3, 'чеков: ' + copy.count);
  check('сумма точная', copy.total === 3500, 'сумма: ' + copy.total);
  check('наличные и QR раздельно', copy.cash === 1500 && copy.qr === 2000, copy.cash + ' / ' + copy.qr);
  check('по точкам: 2 точки', copy.points.length === 2);
  const p1 = copy.points.find((p) => p.id === 'p1');
  check('точка Керуен: 2 чека на 3000', p1 && p1.count === 2 && p1.total === 3000);
  check('слепок сохранён в базу', ctx.DB.dayCopies.length === 1 && ctx.saved > 0);
  check('в слепке есть слот и дата', !!copy.date && !!copy.slot);
}

console.log('\n2. Расписание: 17:30 / 21:00 / 23:30');
{
  const sales = [sale('a', 'p1', 1000, at(10, 0))];
  const ctx = sandbox(baseDb(sales));
  const mod = ctx.window.PosDayCopy;
  const today = at(12, 0);

  check('три слота', mod.SLOTS.length === 3 && mod.SLOTS.map((s) => s.key).join(',') === '17:30,21:00,23:30');

  let made = mod.autoTick(today);            // 12:00 — рано
  check('до 17:30 слепков нет', made.length === 0 && ctx.DB.dayCopies.length === 0);

  made = mod.autoTick(at(17, 35));           // приложение открыто в 17:35
  check('в 17:35 снят слепок 17:30', made.length === 1 && made[0].slot === '17:30');
  check('вовремя — без пометки «позже»', made[0].late === false, 'late=' + made[0].late);

  made = mod.autoTick(at(17, 36));
  check('повторно не снимается', made.length === 0 && ctx.DB.dayCopies.length === 1);

  made = mod.autoTick(at(21, 5));            // 21:00 пропущен на 5 минут
  check('в 21:05 снят слепок 21:00', made.length === 1 && made[0].slot === '21:00');

  made = mod.autoTick(at(23, 30));
  check('в 23:30 снят третий слепок', made.length === 1 && made[0].slot === '23:30');
  check('итого три слепка за день', ctx.DB.dayCopies.length === 3,
    ctx.DB.dayCopies.map((c) => c.slot).join(','));

  const late = mod.capture({ date: at(17, 0), slot: '23:30', late: true });
  check('помеченный «позже» слепок сохраняет пометку', late.late === true);
}

console.log('\n3. Пропущенный слот догоняется при открытии');
{
  const sales = [sale('a', 'p1', 1000, at(10, 0))];
  const ctx = sandbox(baseDb(sales));
  const mod = ctx.window.PosDayCopy;
  const made = mod.autoTick(at(22, 40));    // приложение весь день было закрыто
  const slots = made.map((c) => c.slot).join(',');
  check('сняты оба прошедших слота', slots === '17:30,21:00', slots);
  check('оба помечены «сняты позже»', made.every((c) => c.late === true));
  check('цифры при этом верные', made[0].count === 1 && made[0].total === 1000);
}

console.log('\n4. «Пропаж нет»: чек исчез');
{
  const sales = [sale('a', 'p1', 1000, at(10, 0)), sale('b', 'p1', 2000, at(18, 0))];
  const ctx = sandbox(baseDb(sales));
  const mod = ctx.window.PosDayCopy;
  mod.autoTick(at(17, 35));                  // 17:30: один чек (второй в 18:00)
  mod.autoTick(at(21, 2));                   // 21:00: два чека
  let diffs = mod.compare();
  check('рост фиксируется как рост', diffs.length === 1 && diffs[0].countDelta === 1,
    'Δ=' + (diffs[0] && diffs[0].countDelta));

  // чек удалили в 21:30 — следующий слепок увидит меньше
  ctx.DB.sales = ctx.DB.sales.filter((s) => s.id !== 'b');
  mod.capture();
  diffs = mod.compare();
  const lost = diffs.filter((d) => d.countDelta < 0);
  check('исчезновение чека видно', lost.length === 1, JSON.stringify(lost.map((d) => d.countDelta)));
  check('видно, между какими слепками', lost[0] && lost[0].from === '21:00' && lost[0].to !== '21:00',
    lost[0] ? lost[0].from + ' → ' + lost[0].to : '');
}

console.log('\n5. Копии не уезжают на сервер и не пухнут');
{
  const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.js'), 'utf8');
  const list = (api.match(/var SYNC_COLLECTIONS = \[([^\]]*)\]/) || [])[1] || '';
  check('dayCopies не синхронизируется', list.indexOf('dayCopies') === -1);

  const many = [];
  for (let i = 0; i < 1200; i++) many.push({ id: 'x' + i, date: '2026-01-01', slot: '17:30', at: 1000 + i, count: 1, total: 1, points: [] });
  const ctx = sandbox(Object.assign(baseDb([]), { dayCopies: many }));
  ctx.window.PosDayCopy.capture();
  check('старые слепки подрезаются, свежие остаются', ctx.DB.dayCopies.length <= 400,
    'осталось: ' + ctx.DB.dayCopies.length);
}

/* ---------- 6. В приложении ---------- */
const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
const now = Date.now();
const dayStart = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
const dk = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
})();

function dbWithCopies(copies, sales) {
  return {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }],
    users: [{ id: 'u1', username: 'admin', fullName: 'Владелец', role: 'admin', pointIds: ['p1'], pass: 'pbkdf2$x' }],
    categories: [], products: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    sales: sales || [],
    dayCopies: copies,
    settings: { companyName: 'POS Контроль', importedRanges: [] },
    session: { userId: 'u1', at: now }
  };
}

function copyRow(slot, count, total, atMs) {
  return {
    id: dk + '#' + slot, date: dk, slot, at: atMs || now, late: false,
    count, total, cash: total, qr: 0,
    points: [{ id: 'p1', name: 'Керуен', count, total }],
    sellers: [{ name: 'Айгуль', count, total }]
  };
}

async function boot(db) {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/check',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.localStorage.setItem('poskontrol_server', JSON.stringify({ url: 'https://pos.example.workers.dev', token: 't', autoSync: false }));
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {};
      w.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, points: {} }), text: async () => '{}' });
    }
  });
  await new Promise((r) => setTimeout(r, 1500));
  return dom.window;
}

(async () => {
  console.log('\n6. В приложении: «Проверка» показывает слепки');
  {
    const w = await boot(dbWithCopies([copyRow('17:30', 10, 50000, dayStart + 17.5 * 3600000), copyRow('21:00', 14, 70000, dayStart + 21 * 3600000)]));
    check('модуль загрузился в приложении', !!(w.PosDayCopy && w.PosDayCopy.capture));
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const full = items.find((i) => i.title === 'Копия дня 17:30');
    check('строка «Копия дня 17:30» есть', !!full, items.map((i) => i.title).join(' | '));
    check('в строке чеки и сумма', !!full && /10/.test(full.detail) && /50 000/.test(full.detail), full && full.detail);
    const grow = items.find((i) => i.title.indexOf('Пропаж нет') === 0);
    check('строка «Пропаж нет» есть', !!grow, grow && grow.title);
    check('показан рост чеков', !!grow && grow.level === 'ok' && /\+4/.test(grow.detail), grow && grow.detail);
    w.close();
  }

  console.log('\n7. В приложении: пропажа видна');
  {
    const w = await boot(dbWithCopies([copyRow('17:30', 12, 60000, dayStart + 17.5 * 3600000), copyRow('21:00', 9, 45000, dayStart + 21 * 3600000)]));
    const items = await w.PosSelfCheck.checkEvening(w.currentUser());
    const bad = items.find((i) => i.title === 'Пропаж нет — не сходится');
    check('видно, что чеков стало меньше', !!bad, items.map((i) => i.title).join(' | '));
    check('уровень — ошибка', !!bad && bad.level === 'error');
    check('названы числа', !!bad && /12/.test(bad.detail) && /9/.test(bad.detail), bad && bad.detail);
    check('подсказано, что делать', !!bad && /Изменения|Обновить данные/.test(bad.hint));
    w.close();
  }

  console.log('\n8. Страница «Проверка»: кнопка и список копий');
  {
    const w = await boot(dbWithCopies([copyRow('17:30', 10, 50000, dayStart + 17.5 * 3600000)]));
    await new Promise((r) => setTimeout(r, 400));
    const btn = w.document.getElementById('ckCopies');
    check('кнопка «Копии дня» есть', !!btn);
    if (btn) {
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const modal = w.document.querySelector('.modal-overlay');
      const text = modal ? modal.textContent : '';
      check('окно с копиями открылось', !!modal);
      check('в окне виден слот 17:30', /17:30/.test(text));
      check('в окне видны чеки и сумма', /10/.test(text) && /50 000/.test(text), (text || '').slice(0, 80));
      check('есть кнопка «Снять копию сейчас»', /Снять копию сейчас/.test(text));
    }
    w.close();
  }

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
