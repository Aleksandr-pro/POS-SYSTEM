/**
 * Отметка прихода запоминает точку, на которой работал продавец.
 *
 * Зачем: у продавца может быть несколько точек. Раньше в табеле админ видел
 * только список назначенных точек и не понимал, куда именно человек пришёл
 * сегодня. Теперь точка отметки пишется в запись времени и показывается
 * в табеле (и в выгрузке Excel) первой.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

const now = Date.now();
const d = new Date(now);
const TODAY = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

function makeDb(opts) {
  opts = opts || {};
  var time = [
    // старая отметка второй продавщицы — без точки (как было до 3.6.47)
    { id: 't2', userId: 'u_2', date: TODAY, arriveAt: now - 5 * 3600000, arriveGeo: null, leaveAt: null, leaveGeo: null, updatedAt: now - 5 * 3600000 }
  ];
  if (opts.u1Point) {
    time.push({ id: 't1', userId: 'u_1', date: TODAY, arriveAt: now - 3 * 3600000, arriveGeo: null, leaveAt: null, leaveGeo: null, pointId: opts.u1Point, updatedAt: now - 3 * 3600000 });
  }
  var stockChecks = opts.u1Point
    ? [{ id: 'ch1', at: now - 2 * 3600000, date: TODAY, userId: 'u_1', userName: 'Айгуль', pointId: opts.u1Point, pointName: 'Скай', result: 'match', updatedAt: now - 2 * 3600000 }]
    : [];
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      // у продавца ДВЕ точки
      { id: 'u_1', username: 's1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1', 'p2'], createdAt: 2 },
      // вторая продавщица — старая отметка без точки (как было до 3.6.47)
      { id: 'u_2', username: 's2', fullName: 'Гүлнар', role: 'seller', pointIds: ['p1', 'p2'], createdAt: 3 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p2'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], stockChecks: stockChecks,
    time: time,
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: opts.userId || 'u_a', pointId: opts.u1Point || 'p1', at: now }
  };
}

function open(hash, opts) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { const m = e && e.message; if (!/scrollTo/.test(String(m))) console.log('ERR:', m); });
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + hash, runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(makeDb(opts)));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = function () {};
    }
  });
  return dom.window;
}

(async () => {
  console.log('\n=== Точка в отметке прихода ===');

  /* ---------- 1. продавец отмечается на второй точке ---------- */
  const w = open('#/cash');
  await wait(1900);

  // геолокацию подменяем: в jsdom её нет, а проверяем мы точку, а не GPS
  w.getGeoPosition = function () { return Promise.resolve({ lat: 50.28, lng: 57.16, acc: 12 }); };
  const seller = w.eval("DB.users.find(u => u.id === 'u_1')");
  const ctx = { rerender: function () {}, navigate: function () {} };
  const btn = w.document.createElement('button');

  // в кассе продавец работает на точке «Скай»
  w.DB.session.pointId = 'p2';
  await w.posMarkArrival(seller, ctx, btn, 'p2');

  const entry = w.eval("DB.time.find(t => t.userId === 'u_1')");
  ok('отметка создана', !!entry);
  ok('в отметке записана точка, где он работает', entry && entry.pointId === 'p2', entry && entry.pointId);
  ok('время прихода тоже записано', !!(entry && entry.arriveAt));

  // смена уже открыта — вторая отметка не должна затирать точку на другую без причины
  w.DB.session.pointId = 'p1';
  await w.posMarkArrival(seller, ctx, btn, 'p2');
  const entry2 = w.eval("DB.time.find(t => t.userId === 'u_1')");
  ok('повторная отметка сохраняет ту же точку', entry2 && entry2.pointId === 'p2', entry2 && entry2.pointId);
  ok('запись не размножилась', w.eval("DB.time.filter(t => t.userId === 'u_1').length") === 1);

  // без явной точки берётся активная
  w.eval("DB.time = DB.time.filter(t => t.userId !== 'u_1')");
  w.DB.session.pointId = 'p2';
  await w.posMarkArrival(seller, ctx, btn);
  const entry3 = w.eval("DB.time.find(t => t.userId === 'u_1')");
  ok('без подсказки берётся активная точка', entry3 && entry3.pointId === 'p2', entry3 && entry3.pointId);

  /* ---------- 2. что видит продавец в кассе ---------- */
  const s2 = open('#/cash', { u1Point: 'p2', userId: 'u_1' });
  await wait(1900);
  const strip = String((s2.document.querySelector('.shift-strip') || {}).textContent || '').replace(/\u00a0/g, ' ');
  ok('в кассе у продавца видно время прихода и точку', /Приход/.test(strip) && /Скай/.test(strip), strip.replace(/\s+/g, ' ').slice(0, 70));

  /* ---------- 3. что видит админ в табеле ---------- */
  const a = open('#/time', { u1Point: 'p2' });
  await wait(2000);
  const rows = Array.from(a.document.querySelectorAll('table.tbl tbody tr'));
  const rowOf = name => rows.filter(tr => String(tr.textContent || '').indexOf(name) !== -1)[0];
  const cellText = tr => tr ? Array.from(tr.querySelectorAll('td')).map(td => String(td.textContent || '').replace(/\u00a0/g, ' ').trim()) : [];

  const cells1 = cellText(rowOf('Айгуль'));
  ok('в табеле есть строка продавца с двумя точками', cells1.length > 0);
  ok('колонка «Точка» = точка отметки (Скай)', String(cells1[1] || '').indexOf('Скай') === 0, cells1[1]);
  ok('подписано, что это из двух точек', /из 2 точек/.test(cells1[1] || ''), cells1[1]);

  const cells2 = cellText(rowOf('Гүлнар'));
  ok('старая отметка без точки — видны назначенные точки', /Керуен/.test(cells2[1] || '') && /Скай/.test(cells2[1] || ''), cells2[1]);
  ok('и честная пометка, что точка отметки не записана', /не записана/.test(cells2[1] || ''), cells2[1]);

  const tables = String((a.document.querySelector('#pageRoot') || a.document).textContent || '');
  ok('в подсказке под табелем объяснено, что такое «Точка»', /точка, на которой сотрудник отметил приход/i.test(tables));

  /* ---------- 4. точка попадёт и в выгрузку ---------- */
  const xlsxBlock = String(a.PAGES.time.render.toString());
  ok('в выгрузке табеля есть «Точка отметки»', xlsxBlock.indexOf("'Точка отметки'") !== -1);
  ok('в выгрузке остаются и точки сотрудника', xlsxBlock.indexOf("'Точки сотрудника'") !== -1);

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
