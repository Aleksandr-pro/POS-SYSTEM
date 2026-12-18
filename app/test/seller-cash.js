/**
 * Продавец видит в кассе и на складе ТОЛЬКО свои чеки.
 *
 * Владелец решил: чужие продажи на своей точке продавцу показывать не нужно.
 * Складские числа (остатки, «продано», сверка) при этом остаются по всей точке —
 * это склад, а не чужие деньги, и иначе разъедутся остатки.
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

function makeDb(sessionUserId) {
  const now = Date.now();
  const d = new Date(now);
  const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_1', username: 's1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'], createdAt: 2 },
      { id: 'u_2', username: 's2', fullName: 'Гүлнар', role: 'seller', pointIds: ['p1'], createdAt: 3 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [
      // своя продажа: наличные 500
      { id: 's1', code: 'A1', userId: 'u_1', userName: 'Айгуль', pointId: 'p1', total: 500, payment: 'cash', createdAt: now - 3600000, updatedAt: now - 3600000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 500 }] },
      // чужая продажа на той же точке: QR 700
      { id: 's2', code: 'B2', userId: 'u_2', userName: 'Гүлнар', pointId: 'p1', total: 700, payment: 'qr', createdAt: now - 7200000, updatedAt: now - 7200000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 700 }] }
    ],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 20, baseQty: 20, updatedAt: 1, history: [] }],
    supplies: [], saleChanges: [], expenses: [],
    // смена открыта и сверка сделана — иначе продавец видит не кассу, а «отметьте приход»
    time: [{ id: 't1', userId: sessionUserId, date: key, arriveAt: now - 4 * 3600000, arriveGeo: null, leaveAt: null, leaveGeo: null, pointId: 'p1', updatedAt: now }],
    stockChecks: [{ id: 'ch1', at: now - 3 * 3600000, date: key, userId: sessionUserId, userName: 'Айгуль', pointId: 'p1', pointName: 'Керуен', result: 'match', updatedAt: now }],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: sessionUserId, pointId: 'p1', at: now }
  };
}

async function open(sessionUserId, hash) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => console.log('ERR:', e && e.message));
  const dom = new JSDOM(html, {
    url: 'https://pos.test/' + (hash || '#/cash'), runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(makeDb(sessionUserId)));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  await wait(1900);
  return dom.window;
}

(async () => {
  console.log('\n=== Продавец: только свои чеки ===');

  /* ---------- касса продавца ---------- */
  const w = await open('u_1');
  const box = w.document.querySelector('#todaySalesBox');
  const boxText = String((box && box.textContent) || '').replace(/\u00a0/g, ' ');

  ok('касса открылась (смена и сверка на месте)', !!box, box ? 'есть #todaySalesBox' : 'касса не отрисована');
  ok('в кассе продавца только своя продажа', /Фигурка\s*×\s*1/.test(boxText) && !/#B2/.test(boxText), 'без чека коллеги');
  ok('имя коллеги не показано в списке', boxText.indexOf('Гүлнар') === -1);

  const titles = Array.from(w.document.querySelectorAll('.card-head h3')).map(el => String(el.textContent || '').trim());
  ok('карточка подписана «Мои продажи за сегодня»', titles.indexOf('Мои продажи за сегодня') !== -1, titles.join(' | ').slice(0, 80));
  const subs = Array.from(w.document.querySelectorAll('.card-head .sub')).map(el => String(el.textContent || '').replace(/\u00a0/g, ' ').trim());
  const salesSub = subs.filter(t => /продаж/.test(t))[0] || '';
  ok('в подписи сказано, что чужие чеки не показываются', /чужие чеки не показываются/.test(salesSub), salesSub.slice(0, 70));
  ok('счётчик — одна своя продажа на 500', /^1 продажа на 500/.test(salesSub), salesSub.slice(0, 40));

  const split = String((w.document.querySelector('.cash-split') || {}).textContent || '').replace(/\u00a0/g, ' ');
  ok('в разбивке оплат только свои деньги', /500/.test(split) && split.indexOf('700') === -1, split.replace(/\s+/g, ' ').slice(0, 90));

  const rows = w.document.querySelectorAll('#todaySalesBox tbody tr').length;
  ok('в таблице одна строка', rows === 1, 'строк: ' + rows);

  /* ---------- склад продавца ---------- */
  w.location.hash = '#/stock';
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(1500);
  const stockRows = Array.from(w.document.querySelectorAll('table.tbl tbody tr')).map(tr => String(tr.textContent || ''));
  const salesLike = stockRows.filter(t => /#A1|#B2/.test(t)).length;
  ok('на складе продавцу не показываются чеки коллег', salesLike === 0, 'строк с номерами чеков: ' + salesLike);
  const stockPageText = String((w.document.querySelector('#pageRoot') || {}).textContent || '');
  ok('склад у продавца открывается отчётом по точке', /Отчёт по складу/.test(stockPageText) && /Керуен/.test(stockPageText));

  // карточка «Продажи на точке» живёт на странице точек — проверяем, что и там
  // список чеков для продавца фильтруется (если доступ когда-нибудь откроют)
  ok('фильтр чеков стоит и в карточке «Продажи на точке»',
    w.eval("typeof window.renderStockTable === 'function'") === true &&
    /visibleSales/.test(String(w.renderStockTable.toString())));

  /* ---------- касса владельца ---------- */
  const a = await open('u_a');
  const adminBox = String((a.document.querySelector('#todaySalesBox') || {}).textContent || '');
  ok('владелец видит обе продажи', adminBox.indexOf('Айгуль') !== -1 && adminBox.indexOf('Гүлнар') !== -1);
  const adminTitles = Array.from(a.document.querySelectorAll('.card-head h3')).map(el => String(el.textContent || '').trim());
  ok('у владельца карточка обычная', adminTitles.indexOf('Продажи за сегодня') !== -1, adminTitles.join(' | ').slice(0, 80));
  const adminSub = (Array.from(a.document.querySelectorAll('.card-head .sub')).map(el => String(el.textContent || '')).filter(t => /продаж/.test(t))[0] || '').replace(/\u00a0/g, ' ');
  ok('у владельца обе продажи в счётчике', /^2 продажи/.test(adminSub) && /1 200/.test(adminSub), adminSub.slice(0, 60));
  ok('у владельца нет пометки «чужие чеки»', adminSub.indexOf('чужие чеки') === -1);

  /* ---------- чужие чеки не правятся (регресс) ---------- */
  const seller = w.eval("DB.users.find(u => u.id === 'u_1')");
  const alien = w.eval("DB.sales.find(s => s.id === 's2')");
  ok('чужой чек по-прежнему нельзя править', w.canEditSale(seller, alien) === false);

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
