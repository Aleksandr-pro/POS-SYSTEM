/**
 * Стабильность: старые данные не удаляются, испорченная база не затирается,
 * резерв в IndexedDB восстанавливает данные, самопроверка ловит реальные
 * проблемы, раздел «Проверка» доступен всем ролям.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

const DAY = 86400000;

function makeDb(extra) {
  const now = Date.now();
  return Object.assign({
    version: 1,
    users: [
      { id: 'u_a', username: 'o', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_s', username: 's', fullName: 'Продавец', role: 'seller', pointIds: ['p1'], createdAt: 1 },
      { id: 'u_n', username: 'n', fullName: 'Новичок', role: 'seller', pointIds: [], createdAt: 1 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Скай' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 },
      { id: 'pr2', name: 'Без точки', price: 300, pointIds: [], createdAt: 1 }
    ],
    // старая продажа с фото чека (30 дней) и старый расход (40 дней)
    sales: [{
      id: 's_old', code: 'A-1', userId: 'u_s', userName: 'Продавец', pointId: 'p1', total: 5000,
      payment: 'cash', createdAt: now - 30 * DAY, updatedAt: now - 30 * DAY,
      items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 5000 }],
      receipt: 'data:image/png;base64,AAAA'
    }],
    expenses: [{ id: 'e_old', pointId: 'p1', amount: 1000, reason: 'Аренда', createdAt: now - 40 * DAY, updatedAt: now - 40 * DAY }],
    stock: [{ id: 'st1', pointId: 'p1', productId: 'pr1', qty: 10, baseQty: 10, updatedAt: now, history: [] }],
    supplies: [], saleChanges: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  }, extra || {});
}

function boot(storageValue, opts) {
  const dom = new JSDOM(html, {
    url: (opts && opts.url) || 'https://pos.test/#/dashboard',
    runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      if (storageValue !== null) w.localStorage.setItem('poskontrol_db_v1', storageValue);
      w.matchMedia = w.matchMedia || function () {
        return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  return dom.window;
}

(async () => {
  const results = [];
  const check = (name, cond, extra) => results.push([name, !!cond, extra]);

  /* 1. Старые данные живы после запуска */
  const w = boot(JSON.stringify(makeDb()));
  await wait(1600);
  const oldSale = (w.DB.sales || []).find(s => s.id === 's_old');
  const oldExp = (w.DB.expenses || []).find(e => e.id === 'e_old');
  check('старая продажа (30 дней) не удалена', !!oldSale);
  check('фото старого чека на месте', oldSale && typeof oldSale.receipt === 'string' && oldSale.receipt.indexOf('data:') === 0);
  check('старый расход (40 дней) не удалён', !!oldExp);
  check('причина старого расхода не затёрта', oldExp && oldExp.reason === 'Аренда');
  check('в сборке нет удаления чеков по сроку 7 дней',
    (html.match(/receiptTtlDays: 7,/) || []).length === 0 && html.indexOf('receiptTtlDays: 36500') !== -1);

  /* 2. Самопроверка: структура и реальные проблемы */
  const sc = w.PosSelfCheck.run(w.currentUser());
  check('самопроверка возвращает проверки', sc && Array.isArray(sc.items) && sc.items.length >= 8, sc.items.length);
  check('есть группы «Данные», «Сохранение», «Отправка»',
    ['Данные', 'Сохранение', 'Отправка'].every(g => sc.items.some(i => i.group === g)));
  check('итог считается', sc.summary.total === sc.items.length && sc.summary.level !== undefined);
  // привязку товаров чинит миграция при запуске, поэтому проверяем на живой базе
  w.DB.products.push({ id: 'pr9', name: 'Без точки', price: 100, pointIds: [], createdAt: Date.now() });
  check('найдены товары без точки',
    w.PosSelfCheck.run(w.currentUser()).items.some(i => i.title === 'Товары без точки' && i.level === 'warn'));
  w.DB.products = w.DB.products.filter(p => p.id !== 'pr9');
  check('найден продавец без точки', sc.items.some(i => i.title.indexOf('Продавцы без точки') !== -1));
  check('история показана с датой начала',
    sc.items.some(i => i.title === 'История хранится полностью' && /с \d\d\.\d\d\.\d{4}/.test(i.detail)));
  check('ошибка «сервер не подключён» не мешает проверке',
    sc.items.every(i => typeof i.level === 'string'));

  /* 3. Отчёт для поддержки */
  const report = w.PosSelfCheck.reportText(sc, w.currentUser());
  check('отчёт содержит версию', report.indexOf('POS Контроль ' + w.APP_CONFIG.version) !== -1);
  check('отчёт содержит итог проверок', /Итог: проверок \d+/.test(report));
  check('отчёт содержит строки проверок', /^(OK|ВНИМАНИЕ|ОШИБКА) · /m.test(report));

  /* 4. Дубли ловятся */
  const dupDb = makeDb();
  dupDb.sales.push(Object.assign({}, dupDb.sales[0]));   // тот же id
  const wDup = boot(JSON.stringify(dupDb));
  await wait(1400);
  const dupItems = wDup.PosSelfCheck.run(wDup.currentUser()).items;
  check('дубли записей ловятся', dupItems.some(i => i.title === 'Повторяющиеся записи' && i.level === 'error'));
  check('похожий двойной чек ловится', dupItems.some(i => i.title === 'Похоже на двойной чек'));

  /* 5. Испорченная база: не затираем молча, откладываем копию */
  const wBroken = boot('{"users": [ это не json');
  await wait(1400);
  const brokenKeys = Object.keys(wBroken.localStorage).filter(k => k.indexOf('poskontrol_db_v1_broken_') === 0);
  check('испорченная база отложена в копию', brokenKeys.length === 1, brokenKeys.length);
  check('после испорченной базы приложение живо', !!wBroken.DB && typeof wBroken.DB.users === 'object');
  check('испорченная база показана в «Проверке»',
    wBroken.PosSelfCheck.run(wBroken.currentUser()).items.some(i => i.title === 'Найдена испорченная копия базы'));

  /* 6. Резерв в IndexedDB: восстановление и запись */
  const wMirror = boot(JSON.stringify(makeDb()));
  await wait(1400);
  let stored = null;
  wMirror.PosPhotos = {
    supported: true,
    save: (k, v) => { stored = { k, v }; return Promise.resolve(true); },
    get: () => Promise.resolve(stored && stored.v ? stored.v : null),
    remove: () => Promise.resolve(true)
  };
  wMirror.MIRROR_SAVED_AT = Date.now() - 6000;
  wMirror.saveDB();
  await wait(120);
  check('резерв пишется в IndexedDB', !!stored && stored.k === 'db:main' && stored.v.length > 100);

  // база «потерялась» — восстанавливаем из резерва
  const backupDb = makeDb();
  backupDb.sales.push({
    id: 's_new', code: 'A-2', userId: 'u_s', userName: 'Продавец', pointId: 'p1', total: 700,
    payment: 'cash', createdAt: Date.now(), updatedAt: Date.now(), items: []
  });
  backupDb.savedAt = Date.now();
  stored = { k: 'db:main', v: JSON.stringify(backupDb) };
  wMirror.DB = wMirror.defaultDB();
  wMirror.DB_NEEDS_MIRROR = true;
  wMirror.saveDB();                                  // не должен затереть резерв пустой базой
  check('пока резерв не прочитан, пустая база не пишется', stored.v.length > 100 && JSON.parse(stored.v).sales.length === 2);
  const restoreInfo = await wMirror.restoreDBFromMirror();
  check('база восстановлена из резерва', restoreInfo.source === 'mirror', JSON.stringify(restoreInfo));
  check('в восстановленной базе обе продажи', wMirror.DB.sales.length === 2);
  check('флаг ожидания резерва снят', wMirror.DB_NEEDS_MIRROR === false);

  /* 7. Раздел «Проверка» есть в сборке, права у всех ролей */
  const seller = w.DB.users.find(u => u.id === 'u_s');
  const newbie = w.DB.users.find(u => u.id === 'u_n');
  check('продавцу доступна «Проверка»', w.canAccess(seller, 'check') === true);
  check('админу доступна «Проверка»', w.canAccess(w.currentUser(), 'check') === true);
  check('пункт меню «Проверка» есть в сборке', html.indexOf('Проверка') !== -1 && html.indexOf('PAGES.check') !== -1);
  const noPointItems = w.PosSelfCheck.run(newbie).items;
  check('продавцу без точки «Проверка» говорит про точку',
    noPointItems.some(i => i.title === 'Точка не назначена' && i.level === 'error'));

  /* 8. Повтор отправки после ошибки */
  check('есть авто-повтор отправки', typeof w.POS_API.scheduleRetry === 'function');

  /* 9. Повторная отправка не дублирует записи: страница «Проверка» рисуется */
  w.location.hash = '#/check';
  await wait(600);
  const pageText = w.document.body.textContent || '';
  check('раздел «Проверка» открывается', pageText.indexOf('Проверка') !== -1);
  check('на странице есть сводка состояния', pageText.indexOf('Проверок:') !== -1);
  check('на странице есть кнопка отчёта', pageText.indexOf('Отчёт для поддержки') !== -1);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
