/**
 * «Ночная копия» (03:10) и сжатие фото чеков.
 *
 * Часть 1 — логика без браузера: расписание, содержимое копии, хранение
 * пяти ночей, восстановление.
 * Часть 2 — в приложении: строка в «Проверке», окно «Ночные копии»,
 * скачивание и кнопка «Сделать копию сейчас».
 *
 * Запуск: node test/night-backup.js  (нужен собранный dist)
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

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'night-backup.js'), 'utf8');

function dateKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function sandbox(db, opts) {
  const options = opts || {};
  const mem = options.mem || {};
  const ctx = {
    DB: db,
    window: {},
    console,
    Date,
    Number,
    JSON,
    Math,
    setInterval: () => 1,
    clearInterval: () => {},
    Blob: function () {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
    setTimeout: (fn) => fn && 0,
    APP_CONFIG: { name: 'POS Контроль', version: '3.6.41' },
    dayKey: dateKey,
    dbForStorage: () => ctx.DB,
    saveDB: () => { ctx.saved = (ctx.saved || 0) + 1; },
    importBackup: (payload) => { ctx.restored = payload; ctx.DB = payload.data; }
  };
  ctx.window.PosPhotos = options.unsupported ? { supported: false } : {
    supported: true,
    save: (k, v) => { mem[k] = v; return Promise.resolve(true); },
    get: (k) => Promise.resolve(mem[k] || null),
    remove: (k) => { delete mem[k]; return Promise.resolve(true); }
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

function dbWith(sales) {
  return {
    points: [{ id: 'p1', name: 'Керуен' }],
    users: [{ id: 'u1', fullName: 'Владелец', role: 'admin' }],
    sales: sales || [{ id: 's1', total: 1000, pointId: 'p1', createdAt: at(10, 0) }],
    dayCopies: [],
    backups: [],
    settings: {}
  };
}

(async () => {
  console.log('1. Расписание 03:10');
  {
    const ctx = sandbox(dbWith());
    const mod = ctx.window.PosBackup;
    check('модуль загрузился', !!mod && typeof mod.saveNow === 'function');
    check('время копии — 03:10', mod.TIME.hour === 3 && mod.TIME.minute === 10);
    check('в 02:00 ещё рано', mod.isDue(at(2, 0)) === false);
    check('в 03:20 пора', mod.isDue(at(3, 20)) === true);

    const res = await mod.tick(at(3, 20));
    check('копия снялась', !!res && res.ok === true, JSON.stringify(res && res.meta && res.meta.id));
    check('дата в имени копии — сегодня', res.meta.id === dateKey(at(3, 20)));
    check('повторно за день не снимается', mod.isDue(at(9, 0)) === false);
    check('второй tick ничего не делает', (await mod.tick(at(9, 0))) === null);
  }

  console.log('\n2. Что внутри копии');
  {
    const mem = {};
    const db = dbWith([{ id: 's1', total: 1500, pointId: 'p1', createdAt: at(10, 0) },
      { id: 's2', total: 2500, pointId: 'p1', createdAt: at(12, 0) }]);
    const ctx = sandbox(db, { mem });
    const mod = ctx.window.PosBackup;
    const res = await mod.saveNow({ at: at(3, 12) });
    const key = mod.keyOf(res.meta.id);
    check('копия лежит в хранилище устройства', !!mem[key]);
    const box = JSON.parse(mem[key]);
    check('в копии все продажи дня', box.data.sales.length === 2);
    check('в копии есть точки и сотрудники', box.data.points.length === 1 && box.data.users.length === 1);
    check('помечены приложение, версия и вид копии',
      box.app === 'POS Контроль' && box.version === '3.6.41' && box.kind === 'night');
    check('в метаданных: чеки и размер', res.meta.sales === 2 && res.meta.bytes > 100,
      res.meta.sales + ' чеков, ' + Math.round(res.meta.bytes / 1024) + ' КБ');
    check('копия видна в списке', mod.list().length === 1 && mod.latest().id === res.meta.id);
  }

  console.log('\n3. Пять ночей, не больше');
  {
    const mem = {};
    const ctx = sandbox(dbWith(), { mem });
    const mod = ctx.window.PosBackup;
    for (let i = 7; i >= 0; i--) {
      await mod.saveNow({ at: at(3, 15, -i) });
    }
    const items = mod.list();
    check('осталось пять копий', items.length === 5, 'копий: ' + items.length);
    check('остались самые свежие', items[0].id === dateKey(at(3, 15)) &&
      items[4].id === dateKey(at(3, 15, -4)), items.map((i) => i.id).join(','));
    check('старые удалены из хранилища', Object.keys(mem).length === 5, 'ключей: ' + Object.keys(mem).length);
  }

  console.log('\n4. Восстановление');
  {
    const ctx = sandbox(dbWith());
    const mod = ctx.window.PosBackup;
    const res = await mod.saveNow({ at: at(3, 15) });
    ctx.DB.sales = [];                                   // «всё пропало»
    const back = await mod.restore(res.meta.id);
    check('восстановление вернуло продажи', back === true && ctx.DB.sales.length === 1);
    check('данные взяты из копии', !!ctx.restored && ctx.restored.data.sales.length === 1);
  }

  console.log('\n5. Без хранилища не притворяемся, что копия есть');
  {
    const ctx = sandbox(dbWith(), { unsupported: true });
    const mod = ctx.window.PosBackup;
    check('поддержка определяется', mod.supported() === false);
    const res = await mod.saveNow();
    check('без хранилища — понятный отказ', res.ok === false && res.reason === 'unsupported');
  }

  console.log('\n6. Фото чеков сжимаются сильнее');
  {
    const cash = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages-cash.js'), 'utf8');
    check('чек снимается в 1024 px', /compressImage\(file, 1024, 0\.6\)/.test(cash));
    check('прежних 1280 px в чеке нет', !/compressImage\(file, 1280/.test(cash));
    check('фото товара не тронуто (720)', /compressImage\(file, 720, 0\.72\)/.test(
      fs.readFileSync(path.join(__dirname, '..', 'src', 'pages-products.js'), 'utf8')));
  }

  /* ---------- 7. В приложении ---------- */
  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
  const now = Date.now();

  async function boot(db, mem) {
    const dom = new JSDOM(html, {
      url: 'https://pos.test/#/check',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
        w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
        w.scrollTo = () => {};
        try { w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {}; } catch (e) {}
        w.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, points: {} }), text: async () => '{}' });
      }
    });
    await new Promise((r) => setTimeout(r, 1500));
    const w = dom.window;
    // подменяем хранилище: в jsdom нет IndexedDB, а логику проверить нужно
    w.PosPhotos = {
      supported: true,
      save: (k, v) => { mem[k] = v; return Promise.resolve(true); },
      get: (k) => Promise.resolve(mem[k] || null),
      remove: (k) => { delete mem[k]; return Promise.resolve(true); }
    };
    return w;
  }

  const appDb = {
    version: 1,
    points: [{ id: 'p1', name: 'Керуен' }],
    users: [{ id: 'u1', username: 'admin', fullName: 'Владелец', role: 'admin', pointIds: ['p1'], pass: 'pbkdf2$x' }],
    categories: [], products: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    sales: [{ id: 's1', total: 1000, pointId: 'p1', createdAt: now - 3600000 }],
    dayCopies: [], backups: [],
    settings: { companyName: 'POS Контроль', importedRanges: [] },
    session: { userId: 'u1', at: now }
  };

  console.log('\n7. В приложении: строка «Ночная копия»');
  {
    const mem = {};
    const w = await boot(JSON.parse(JSON.stringify(appDb)), mem);
    check('модуль загрузился', !!(w.PosBackup && w.PosBackup.saveNow));

    let items = w.PosSelfCheck.checkBackups();
    check('без копий — предупреждение', items.length === 1 && items[0].level === 'warn', items[0] && items[0].title);
    check('подсказано, что копия будет в 03:10', /03:10/.test(items[0].detail), items[0] && items[0].detail);

    const res = await w.PosBackup.saveNow();
    check('копия снялась из приложения', res.ok === true);
    items = w.PosSelfCheck.checkBackups();
    check('после копии — «на месте»', items[0].level === 'ok' && /Ночная копия на месте/.test(items[0].title), items[0] && items[0].detail);
    check('в строке число чеков и размер', /чеков: 1/.test(items[0].detail) && /КБ|МБ/.test(items[0].detail), items[0].detail);
    w.close();
  }

  console.log('\n8. В приложении: окно «Ночные копии»');
  {
    const mem = {};
    const w = await boot(JSON.parse(JSON.stringify(appDb)), mem);
    await w.PosBackup.saveNow({ at: now - 86400000 });
    await w.PosBackup.saveNow({ at: now });

    const btn = w.document.getElementById('ckBackups');
    check('кнопка «Ночные копии» есть', !!btn);
    if (btn) {
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const modal = w.document.querySelector('.modal-overlay');
      const text = modal ? modal.textContent : '';
      check('окно открылось', !!modal);
      check('в окне обе копии', (text.match(/Чеков: 1/g) || []).length === 2, (text.match(/Чеков: \d+/g) || []).join(' | '));
      check('есть «Скачать» и «Вернуть»', /Скачать/.test(text) && /Вернуть/.test(text));
      check('есть «Сделать копию сейчас»', /Сделать копию сейчас/.test(text));

      const dl = modal && modal.querySelector('[data-download]');
      if (dl) {
        dl.click();
        await new Promise((r) => setTimeout(r, 200));
        const toastText = w.document.body.textContent;
        check('скачивание не падает', /Копия скачана|не удалось/i.test(toastText));
      } else {
        check('скачивание не падает', false, 'кнопка скачивания не найдена');
      }
    }
    w.close();
  }

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  process.exit(fail ? 1 : 0);
})();
