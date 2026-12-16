/**
 * Наборы данных для проверок «все разделы на живых данных».
 *
 * makeProductionDb() — похоже на настоящую базу (7 точек, 29 сотрудников,
 * 81 товар, 705 продаж, 161 строка склада, расходы, смены, правки).
 * makeHostileDb() — то же, но с «мусором», который прилетает с сервера:
 * null-записи, отсутствующие поля, строки вместо чисел, чужие id.
 * Приложение не должно падать ни на одном из наборов.
 */
const DAY = 86400000;

function makeProductionDb(now) {
  const t = now || Date.now();

  const points = ['Керуен', 'Sky', 'My Kids', 'Dalida Plaza', 'Elegant Park', 'Косички Керуен', 'Гипс Sky']
    .map((name, i) => ({
      id: 'p' + (i + 1),
      name: name,
      address: i % 2 ? 'г. Актобе, ул. А' + i : '',
      lat: i % 3 ? null : '50.28',
      lng: i % 3 ? null : '57.16'
    }));

  const users = [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', pointIds: ['p1'], createdAt: 1 }];
  for (let i = 1; i <= 28; i++) {
    users.push({
      id: 'u' + i, username: 'user' + i, fullName: 'Сотрудник ' + i,
      role: i % 9 === 0 ? 'dev' : 'seller',
      pointIds: i % 7 === 0 ? [] : ['p' + (i % 5 + 1)],
      workStart: '09:00', workEnd: '18:00', createdAt: 1
    });
  }

  const categories = [{ id: 'c1', name: 'Гипс' }, { id: 'c2', name: 'Напитки' }];

  const products = [];
  for (let i = 1; i <= 81; i++) {
    products.push({
      id: 'pr' + i, name: 'Товар ' + i, price: 100 * i,
      categoryId: i % 3 ? 'c1' : 'c2',
      pointIds: i % 11 === 0 ? [] : ['p' + (i % 5 + 1)],
      createdAt: 1,
      photo: i % 13 === 0 ? 'idb:products:pr' + i + ':photo' : null,
      photoPruned: i % 17 === 0
    });
  }

  const sales = [];
  for (let i = 1; i <= 705; i++) {
    const at = t - Math.floor(Math.random() * 30) * DAY - 3600000;
    sales.push({
      id: 's' + i, code: 'A-' + i,
      userId: 'u' + (i % 28 + 1), userName: 'Сотрудник ' + (i % 28 + 1),
      pointId: 'p' + (i % 5 + 1),
      total: 1000 * (i % 40),
      payment: ['cash', 'qr', 'mixed'][i % 3],
      cashAmount: i % 3 === 2 ? 500 : undefined,
      qrAmount: i % 3 === 2 ? 1500 : undefined,
      createdAt: at, updatedAt: at,
      items: [{ productId: 'pr' + (i % 81 + 1), name: 'Товар ' + (i % 81 + 1), qty: 1 + (i % 3), price: 100 }],
      receipt: i % 5 === 0 ? 'data:image/png;base64,AAA' : null,
      receiptPruned: i % 23 === 0
    });
  }

  const stock = [];
  for (let i = 1; i <= 161; i++) {
    stock.push({
      id: 'st' + i, pointId: 'p' + (i % 7 + 1), productId: 'pr' + (i % 81 + 1),
      qty: i % 9 ? 10 : 0, baseQty: 10, updatedAt: t,
      history: [{ at: t, delta: -1, qty: 9, reason: 'sale' }]
    });
  }

  const expenses = [];
  for (let i = 1; i <= 40; i++) {
    expenses.push({
      id: 'e' + i, pointId: 'p' + (i % 5 + 1), amount: 500 * i,
      reason: 'Расход ' + i, createdAt: t - (i % 10) * DAY, updatedAt: t
    });
  }

  const time = [];
  for (let i = 1; i <= 200; i++) {
    time.push({
      id: 't' + i, userId: 'u' + (i % 28 + 1), pointId: 'p' + (i % 5 + 1),
      date: '2026-12-' + String(i % 28 + 1).padStart(2, '0'),
      startAt: t - 8 * 3600000, endAt: t - 3600000, createdAt: t - DAY, updatedAt: t
    });
  }

  const saleChanges = [];
  for (let i = 1; i <= 30; i++) {
    saleChanges.push({
      id: 'sc' + i, type: i % 2 ? 'edit' : 'cancel', saleId: 's' + i, saleCode: 'A-' + i,
      userId: 'u' + i, userName: 'Сотрудник ' + i, pointId: 'p' + (i % 5 + 1),
      at: t - 3600000, saleAt: t - 7200000,
      before: { total: 1000, payment: 'cash', hasReceipt: true },
      after: i % 2 ? { total: 1200, payment: 'qr', hasReceipt: false } : null,
      items: [{ name: 'Товар 1', qty: 1 }]
    });
  }

  return {
    version: 1, users: users, points: points, categories: categories, products: products,
    sales: sales, stock: stock, expenses: expenses, time: time, saleChanges: saleChanges,
    supplies: [], stockChecks: [],
    settings: { companyName: 'POS Контроль', importedRanges: [], theme: 'dark' },
    session: { userId: 'u_a', at: t }
  };
}

/** Тот же набор, но с мусором из реальной синхронизации. */
function makeHostileDb(now) {
  const db = makeProductionDb(now);
  db.points.push(null, { name: 'Без id' }, { id: 'p_null', name: null, address: 12, lat: 'abc', lng: {} });
  db.users.push(null, { id: 'u_bad', username: null, fullName: null, role: 'unknown' }, { id: 'u_same', username: 'x' });
  db.products.push(null, { id: 'pr_bad', name: null, price: 'сто', pointIds: 'p1' }, { id: 'pr_x', name: 'Без цены', pointIds: null });
  db.sales.push(null, { id: 's_bad', total: null, createdAt: 'вчера', items: null, payment: null });
  db.sales.push({ id: 's_noitems', code: null, pointId: 'p_unknown', total: '1000', createdAt: Date.now(), items: 'мусор' });
  db.stock.push(null, { id: 'st_bad', pointId: 'p_unknown', productId: 'pr_bad', qty: null });
  db.expenses.push(null, { id: 'e_bad', amount: 'много', pointId: null });
  db.time.push(null, { id: 't_bad', userId: 'u_missing', date: null });
  db.saleChanges.push(null, { id: 'sc_bad', type: null, at: null, before: null });
  db.categories.push(null, { id: 'c_bad', name: null });
  db.settings = null;
  db.session = { userId: 'u_a', at: Date.now() };
  return db;
}

module.exports = { makeProductionDb, makeHostileDb, DAY };
