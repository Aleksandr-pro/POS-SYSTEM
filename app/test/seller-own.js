/**
 * Продавец видит, правит и отменяет ТОЛЬКО свои продажи.
 * Все правки и отмены попадают в «Изменения», у админа на разделе — счётчик.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const db = {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_1', username: 's1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'], createdAt: 2 },
      { id: 'u_2', username: 's2', fullName: 'Гүлнар', role: 'seller', pointIds: ['p1'], createdAt: 3 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [
      { id: 's1', code: 'A1', userId: 'u_1', userName: 'Айгуль', pointId: 'p1', total: 500, payment: 'cash', createdAt: now - 3600000, updatedAt: now - 3600000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 500 }] },
      { id: 's2', code: 'B2', userId: 'u_2', userName: 'Гүлнар', pointId: 'p1', total: 700, payment: 'qr', createdAt: now - 7200000, updatedAt: now - 7200000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 700 }] }
    ],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 20, baseQty: 20, updatedAt: 1, history: [] }],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_1', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/cash', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1900);

  const results = [];
  const seller = w.eval("DB.users.find(u => u.id === 'u_1')");
  const own = w.eval("DB.sales.find(s => s.id === 's1')");
  const alien = w.eval("DB.sales.find(s => s.id === 's2')");

  results.push(['свою продажу продавец видит', w.canSeeSale(seller, own) === true]);
  results.push(['чужую продажу продавец не видит', w.canSeeSale(seller, alien) === false]);
  results.push(['свою продажу можно отменить', w.canEditSale(seller, own) === true]);
  results.push(['чужую продажу нельзя ни править, ни отменять', w.canEditSale(seller, alien) === false]);

  // попытка отменить чужую — отказ и без записи в изменениях
  let refused = false;
  try { w.cancelSale(alien.id, { id: 'u_1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'] }, 'нельзя'); }
  catch (e) { refused = true; }
  var alienAfter = w.eval("DB.sales.find(s => s.id === 's2')");
  var alienLogged = w.eval("(DB.saleChanges || []).some(c => c.saleId === 's2')");
  results.push(['отмена чужой продажи отклоняется', !alienAfter.cancelled && !alienLogged]);

  // своя отмена — попала в «Изменения»
  w.cancelSale('s1', { id: 'u_1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'] }, 'ошибка кассы');
  const changes = w.eval("DB.saleChanges || []");
  results.push(['своя отмена записана в «Изменения»', changes.length >= 1 && changes[0].type === 'cancel' && changes[0].userName === 'Айгуль']);

  // счётчик у админа
  const admin = w.eval("DB.users.find(u => u.id === 'u_a')");
  const unread = w.unreadChangesCount(admin);
  results.push(['у админа на разделе виден счётчик новых изменений', unread >= 1]);
  w.markChangesSeen(); w.saveDB();
  results.push(['после просмотра счётчик гаснет', w.unreadChangesCount(admin) === 0]);

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');
  results.push(['в списке изменений продавец видит только свои', built.indexOf("if (user.role === 'seller' && c.userId !== user.id) return false;") !== -1]);
  results.push(['окно правок на точке скрывает чужие чеки', built.indexOf('canSeeSale(user, s)') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
