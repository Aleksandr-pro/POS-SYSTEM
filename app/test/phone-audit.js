/**
 * Телефонный аудит: сборка приложения запускается «как на iPhone» и проверяется то,
 * что увидит продавец. Реальный браузер не нужен — работает на jsdom, поэтому
 * запускается и там, где Chromium/Puppeteer недоступны.
 *
 * Что проверяется: установка на телефон (viewport, manifest, офлайн-кэш), экран входа,
 * гейт «приход → сверка склада → касса», продажа, точные суммы, изоляция точек,
 * 10 разделов админа, блоки «Проверки», телефонные детали (inputmode, safe-area, фото).
 *
 * Запуск:
 *   cd app && python3 build.py
 *   PUPPETEER_SKIP_DOWNLOAD=1 npm i jsdom --no-save
 *   node test/phone-audit.js
 *
 * Данные — синтетические (2 точки, 3 товара, 3 чека). Ничего никуда не отправляется,
 * сеть выключена намеренно: проверяем офлайн-поведение, как в магазине без интернета.
 */
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const DIST = path.join(APP, 'dist', 'index.html');
const IOS = path.join(APP, 'ios-build');

if (!fs.existsSync(DIST)) {
  console.log('Нет сборки: ' + DIST);
  console.log('Сначала выполните:  cd app && python3 build.py');
  process.exit(2);
}

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  console.log('Нет jsdom. Установите:  PUPPETEER_SKIP_DOWNLOAD=1 npm i jsdom --no-save');
  process.exit(2);
}

const distHtml = fs.readFileSync(DIST, 'utf8');
const iosIndex = path.join(IOS, 'index.html');
const iosHtml = fs.existsSync(iosIndex) ? fs.readFileSync(iosIndex, 'utf8') : '';
const wait = ms => new Promise(r => setTimeout(r, ms));

/* Версия берётся из сборки, а не вписана руками: тест не должен ломаться на каждом релизе */
const BUILD_VERSION = ((fs.readFileSync(path.join(APP, 'build.py'), 'utf8').match(/VERSION\s*=\s*'([^']+)'/) || [])[1]) || '';

const results = [];
const add = (name, ok, extra) => results.push([name, !!ok, extra]);
const now = Date.now();

function makeDB(role) {
  return {
    version: 1,
    users: [
      { id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1 },
      { id: 'u_1', username: 's1', fullName: 'Айгуль', role: 'seller', pointIds: ['p1'], createdAt: 2 },
      { id: 'u_2', username: 's2', fullName: 'Гүлнар', role: 'seller', pointIds: ['p1'], createdAt: 3 },
      { id: 'u_3', username: 's3', fullName: 'Без точки', role: 'seller', pointIds: [], createdAt: 4 }
    ],
    points: [{ id: 'p1', name: 'Керуен' }, { id: 'p2', name: 'Sky' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [
      { id: 'pr1', name: 'Фигурка', price: 1499, pointIds: ['p1', 'p2'], createdAt: 1 },
      { id: 'pr2', name: 'Ваза', price: 3200, pointIds: ['p2'], createdAt: 2 }
    ],
    sales: [
      { id: 's1', code: 'A1', userId: 'u_1', userName: 'Айгуль', pointId: 'p1', total: 1499, payment: 'cash', createdAt: now - 3600000, updatedAt: now - 3600000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 1499 }] },
      { id: 's2', code: 'B2', userId: 'u_2', userName: 'Гүлнар', pointId: 'p1', total: 3200, payment: 'qr', createdAt: now - 7200000, updatedAt: now - 7200000, items: [{ productId: 'pr2', name: 'Ваза', qty: 1, price: 3200 }] },
      { id: 's3', code: 'C3', userId: 'u_2', userName: 'Гүлнар', pointId: 'p2', total: 1499, payment: 'cash', createdAt: now - 1800000, updatedAt: now - 1800000, items: [{ productId: 'pr1', name: 'Фигурка', qty: 1, price: 1499 }] }
    ],
    stock: [
      { id: 'st1', pointId: 'p1', productId: 'pr1', qty: 20, baseQty: 20, updatedAt: 1, history: [] },
      { id: 'st2', pointId: 'p2', productId: 'pr2', qty: 5, baseQty: 5, updatedAt: 2, history: [] }
    ],
    supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    dayCopies: [], backups: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: role === 'admin' ? { userId: 'u_a', at: now }
      : role === 'seller' ? { userId: 'u_1', at: now }
        : role === 'nopoint' ? { userId: 'u_3', at: now } : null
  };
}

/** Открывает одиночную сборку «на iPhone 390×844, DPR 3, без интернета» */
async function boot(db) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(String((e && e.message) || e)));
  vc.on('error', (...a) => errors.push(a.join(' ')));
  const dom = new JSDOM(distHtml, {
    url: 'https://pos.test/#/login', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.innerWidth = 390; w.innerHeight = 844; w.devicePixelRatio = 3;
      w.ontouchstart = null; w.navigator.maxTouchPoints = 5;
      w.matchMedia = w.matchMedia || function (q) {
        return { matches: /max-width:\s*(3\d\d|4\d\d|5\d\d|7\d\d)px/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
      };
      w.fetch = () => Promise.reject(new Error('offline'));
      w.scrollTo = () => {};
      w.addEventListener('error', e => errors.push('window.error: ' + (e && e.message)));
    }
  });
  await wait(1800);
  dom.errors = errors;
  return dom;
}

/** Переход по разделу, как нажатие в нижнем меню; возвращает видимый текст экрана */
async function go(dom, page) {
  dom.window.location.hash = '#/' + page;
  dom.window.dispatchEvent(new dom.window.Event('hashchange'));
  await wait(600);
  const el = dom.window.document.getElementById('app');
  return (el ? el.textContent : '') || '';
}

const noImpl = list => list.filter(e => !/Not implemented/i.test(e));

(async () => {
  /* ---------- 1. Установка на телефон ---------- */
  console.log('[1/7] Установка на телефон: viewport, иконки, PWA-метаданные');
  add('viewport: width=device-width + viewport-fit=cover', /name="viewport"[\s\S]{0,120}width=device-width[\s\S]{0,60}viewport-fit=cover/.test(distHtml));
  add('theme-color задан', /name="theme-color"/.test(distHtml));
  add('apple-mobile-web-app-capable=yes', /name="apple-mobile-web-app-capable"\s+content="yes"/.test(distHtml));
  add('apple-mobile-web-app-title = «POS Контроль»', /apple-mobile-web-app-title"\s+content="POS Контроль"/.test(distHtml));
  add('apple-touch-icon подключён', /rel="apple-touch-icon"/.test(distHtml));
  add('одиночный HTML: иконка встроена (data:)', /rel="icon" href="data:image\/png/.test(distHtml));
  add('theme-color переключается в тёмной теме', /prefers-color-scheme:\s*dark/.test(distHtml));
  add('версия сборки совпадает со build.py (' + BUILD_VERSION + ')', !!BUILD_VERSION && distHtml.indexOf("version: '" + BUILD_VERSION + "'") !== -1);

  /* ---------- 2. PWA-файлы сайта ---------- */
  console.log('[2/7] Сайт: manifest и офлайн-кэш');
  add('manifest подключён на сайте', /rel="manifest"/.test(iosHtml));
  if (fs.existsSync(path.join(IOS, 'manifest.json'))) {
    const mani = JSON.parse(fs.readFileSync(path.join(IOS, 'manifest.json'), 'utf8'));
    add('manifest: display=standalone', mani.display === 'standalone');
    add('manifest: start_url относительный', String(mani.start_url).indexOf('http') !== 0);
    add('manifest: язык ru', mani.lang === 'ru');
    add('manifest: все иконки существуют (' + (mani.icons || []).length + ' шт)', (mani.icons || []).every(i => fs.existsSync(path.join(IOS, i.src))));
    add('manifest: есть maskable-иконка', (mani.icons || []).some(i => String(i.purpose).indexOf('maskable') !== -1));
  } else {
    add('manifest.json на месте', false, 'нет файла ios-build/manifest.json');
  }

  if (fs.existsSync(path.join(IOS, 'sw.js'))) {
    const sw = fs.readFileSync(path.join(IOS, 'sw.js'), 'utf8');
    const cacheName = (sw.match(/CACHE_NAME\s*=\s*'([^']+)'/) || [])[1] || '';
    add('sw: кэш назван по версии (' + cacheName + ')', !BUILD_VERSION || cacheName.indexOf('v' + BUILD_VERSION) !== -1);
    const assets = [...sw.matchAll(/'\.\/([^']*)'/g)].map(m => m[1]).filter(Boolean);
    const missing = assets.filter(a => !fs.existsSync(path.join(IOS, a)));
    add('sw: все ' + assets.length + ' файлов офлайн-кэша на месте', missing.length === 0, missing.join(','));
    add('sw: офлайн-оболочка (навигация из кэша)', /index\.html/.test(sw) && /respondWith/.test(sw));
  } else {
    add('sw.js на месте', false, 'нет файла ios-build/sw.js');
  }

  /* ---------- 3. Конфигурация сайта ---------- */
  console.log('[3/7] Сайт: прокси /api, заголовки, отсутствие CDN');
  const vercelPath = path.join(IOS, 'vercel.json');
  const vercel = fs.existsSync(vercelPath) ? fs.readFileSync(vercelPath, 'utf8') : '';
  add('vercel: /api/* проксируется на воркер', /"source":\s*"\/api\/:path\*"/.test(vercel) && /workers\.dev/.test(vercel));
  add('vercel: sw.js отдаётся без кэша', /\/sw\.js[\s\S]{0,200}no-cache/.test(vercel));
  add('_redirects: всё на index.html (SPA)', fs.existsSync(path.join(IOS, '_redirects')) && /\/index\.html\s+200/.test(fs.readFileSync(path.join(IOS, '_redirects'), 'utf8')));
  add('_headers: nosniff', fs.existsSync(path.join(IOS, '_headers')) && /nosniff/.test(fs.readFileSync(path.join(IOS, '_headers'), 'utf8')));
  add('скрипты подключены относительными путями', /<script src="(?!http|\/)/.test(iosHtml));
  add('нет загрузки с localhost/127.0.0.1', !/(src|href)="[^"]*(localhost|127\.0\.0\.1)/.test(iosHtml + distHtml));
  const cdn = distHtml.match(/(src|href)="https?:\/\/[^"]+"/g) || [];
  add('нет внешних CDN в сборке', cdn.length === 0, cdn.slice(0, 3).join(' '));
  // version.json — по нему телефоны узнают о новой версии
  const verPath = path.join(IOS, 'version.json');
  if (fs.existsSync(verPath)) {
    let ver = null;
    try { ver = JSON.parse(fs.readFileSync(verPath, 'utf8')); } catch (e) { ver = null; }
    add('version.json на сайте читается', !!ver);
    add('version.json: версия совпадает со сборкой (' + (ver && ver.version) + ')', !!ver && ver.version === BUILD_VERSION);
    add('version.json: обновление принудительное, отсчёт 3 минуты',
      !!ver && ver.forced === true && Number(ver.graceSec) === 180, ver ? ver.forced + '/' + ver.graceSec : '');
    add('version.json: есть ссылка на APK', !!ver && /^https:\/\//.test(String(ver.apk || '')), ver ? String(ver.apk).slice(0, 48) : '');
    add('version.json: есть строка «что нового»', !!ver && String(ver.notes || '').length > 10);
  } else {
    add('version.json на сайте', false, 'нет файла ios-build/version.json');
  }
  add('version.json отдаётся без кэша и с CORS',
    /\/version\.json[\s\S]{0,220}no-store/.test(vercel) && /\/version\.json[\s\S]{0,220}Access-Control-Allow-Origin/.test(vercel));
  const swText = fs.existsSync(path.join(IOS, 'sw.js')) ? fs.readFileSync(path.join(IOS, 'sw.js'), 'utf8') : '';
  add('version.json не кешируется service worker\'ом',
    /version\.json/.test(swText) && /no-store/.test(swText));

  const norm = t => t.replace(/version: '[^']*'/, "version: 'V'").replace(/pos-kontrol-v[\d.]+/g, 'pos-kontrol-vV');
  const syncDiff = fs.readdirSync(IOS).filter(f => /\.(js|css)$/.test(f))
    .filter(f => !fs.existsSync(path.join(APP, 'src', f)) || norm(fs.readFileSync(path.join(IOS, f), 'utf8')) !== norm(fs.readFileSync(path.join(APP, 'src', f), 'utf8')));
  add('ios-build совпадает с src (кроме подставленной версии)', syncDiff.length === 0, syncDiff.join(','));

  /* ---------- 4. Вход и продавец ---------- */
  console.log('[4/7] Телефон продавца: вход, гейт кассы, продажа');
  const anon = await boot(makeDB('anon'));
  add('открывается экран входа', /Войти|Логин|Пароль/.test(anon.window.document.body.textContent || ''));
  add('поля логина и пароля на месте', /id="login|name="username"|id="password|type="password"/.test(anon.window.document.body.innerHTML));
  add('на входе нет JS-ошибок', noImpl(anon.errors).length === 0, noImpl(anon.errors).slice(0, 2).join(' | '));

  const seller = await boot(makeDB('seller'));
  add('продавец попал в свой раздел', /Керуен/.test(seller.window.document.body.textContent || ''));
  add('нижняя навигация для телефона отрисована', /bottomnav/.test(seller.window.document.body.innerHTML));

  const gateText = await go(seller, 'cash');
  add('гейт: сначала «Отметьте приход на работу»', /Отметьте приход на работу|Я на месте/.test(gateText), gateText.slice(0, 80));
  const marked = seller.window.eval(`(function(){
    var u = DB.users.find(function(x){return x.id==='u_1';});
    DB.time.push({id:'t1', userId:u.id, date: dayKey(new Date()), arriveAt: Date.now()-3600000, arriveGeo:null, leaveAt:null, leaveGeo:null, updatedAt: Date.now()});
    saveDB();
    saveStockCheck({pointId:'p1', result:'match'}, u);
    var g = cashAccessGate(u, 'p1');
    return {reason: g.reason, check: !!g.check};
  })()`);
  add('гейт: приход + сверка склада открывают кассу', marked.reason === 'ok', JSON.stringify(marked));

  const cashText = await go(seller, 'cash');
  add('касса открывается, товар своей точки виден', /Фигурка/.test(cashText), cashText.slice(0, 80));
  add('чек с чужой точки (Sky) не виден', !/C3/.test(cashText) && !/Sky/.test(cashText), cashText.slice(0, 100));
  add('чеки коллег по своей точке продавцу НЕ показываются', !/Гүлнар/.test(cashText), /Мои продажи/.test(cashText) ? 'карточка «Мои продажи»' : '');
  add('своя карточка подписана «Мои продажи за сегодня»', /Мои продажи за сегодня/.test(cashText));

  const sale = seller.window.eval(`(function(){
    var u = DB.users.find(function(x){return x.id==='u_1';});
    var before = stockRow('p1','pr1').qty;
    var s = createSale({pointId:'p1', items:[{productId:'pr1', name:'Фигурка', price:1499, qty:1}], total:1499, payment:'cash', cashAmount:1499}, u);
    saveDB();
    return {total: s.total, qty: stockRow('p1','pr1').qty, before: before};
  })()`);
  add('продажа с телефона создаётся, сумма точная (1499)', sale.total === 1499, JSON.stringify(sale));
  add('склад списался ровно на 1 (20 → 19)', sale.before === 20 && sale.qty === 19, JSON.stringify(sale));
  const moneyStr = seller.window.eval('fmtMoney(1499)');
  add('деньги печатаются точно: «' + moneyStr + '»', /1\s?499/.test(moneyStr) && !/тыс|млн|K\b/.test(moneyStr));

  const canSeeOwn = seller.window.eval("canSeeSale(DB.users.find(u=>u.id==='u_1'), DB.sales.find(s=>s.id==='s1'))");
  const canSeeAlien = seller.window.eval("canSeeSale(DB.users.find(u=>u.id==='u_1'), DB.sales.find(s=>s.id==='s2'))");
  add('продавец видит свой чек и не видит чужой', canSeeOwn === true && canSeeAlien === false);

  const sellerPages = ['cash', 'products', 'stock', 'time', 'analytics', 'changes', 'check'];
  const sellerBad = [];
  for (const p of sellerPages) {
    const t = await go(seller, p);
    if (/ограничен для вашей роли|Не удалось открыть/i.test(t) || !t.trim()) sellerBad.push(p);
  }
  add('все ' + sellerPages.length + ' разделов продавца открываются', sellerBad.length === 0, sellerBad.join(','));
  add('у продавца нет JS-ошибок за всю навигацию', noImpl(seller.errors).length === 0, noImpl(seller.errors).slice(0, 2).join(' | '));

  /* ---------- 5. Без точки ---------- */
  console.log('[5/7] Продавец без назначенной точки');
  const nop = await boot(makeDB('nopoint'));
  const nopText = await go(nop, 'cash');
  add('без точки — понятное сообщение вместо кассы', /не назначена точка|Точка не назначена/i.test(nopText), nopText.slice(0, 90));
  add('без точки приложение не падает', noImpl(nop.errors).length === 0, noImpl(nop.errors).slice(0, 2).join(' | '));

  /* ---------- 6. Админ ---------- */
  console.log('[6/7] Телефон админа: 10 разделов и «Проверка»');
  const admin = await boot(makeDB('admin'));
  const allPages = ['dashboard', 'cash', 'products', 'stock', 'points', 'time', 'analytics', 'changes', 'check', 'settings'];
  const bad = [], empty = [];
  for (const p of allPages) {
    const t = await go(admin, p);
    if (/Не удалось открыть|ограничен для вашей роли/i.test(t)) bad.push(p);
    if (!t.trim()) empty.push(p);
  }
  add('10 разделов админа открываются', bad.length === 0 && empty.length === 0, [...bad, ...empty].join(','));
  const checkText = await go(admin, 'check');
  add('«Проверка»: блок «Вечернее окно»', /Вечернее окно/.test(checkText));
  add('«Проверка»: строка «Ночная копия»', /Ночная копия|Ночные копии/.test(checkText));
  add('«Проверка»: строка «Копия дня»/«Пропаж нет»', /Копи[яи] дня|Пропаж нет/.test(checkText));
  add('«Проверка»: месячный лимит тарифа Paid', /месяц|25\s?млрд|Paid/i.test(distHtml) && /\/api\/budget/.test(distHtml));
  add('у админа нет JS-ошибок за всю навигацию', noImpl(admin.errors).length === 0, noImpl(admin.errors).slice(0, 2).join(' | '));

  /* ---------- 7. Телефонные детали ---------- */
  console.log('[7/7] Телефонные детали: клавиатура, safe-area, фото');
  add('фото чека: 1024 px / q0.6', /compressImage\([^)]*1024,\s*0\.6/.test(distHtml));
  add('фото товара: 720 px / q0.72', /compressImage\([^)]*720,\s*0\.72/.test(distHtml));
  add('поля сумм с цифровой клавиатурой (inputmode)', /inputmode="numeric"/.test(distHtml));
  const cssPath = path.join(APP, 'src', 'styles.css');
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '';
  const safeAreas = (css.match(/safe-area-inset/g) || []).length;
  add('safe-area для iPhone (' + safeAreas + ' мест)', safeAreas >= 8);
  add('мобильные стили (@media max-width)', /@media[^{]*max-width/.test(css));
  add('таблицы прокручиваются на телефоне', /overflow-x:\s*auto/.test(css));

  /* ---------- Итог ---------- */
  let badCount = 0;
  results.forEach(([n, ok, extra]) => {
    if (!ok) badCount++;
    console.log((ok ? '  ✓ ' : '  ✗ ') + n + (!ok && extra ? '  → ' + extra : ''));
  });
  console.log('\n=== Итог: ' + (results.length - badCount) + ' успешно, ' + badCount + ' с ошибками ===');
  process.exit(badCount ? 1 : 0);
})().catch(e => {
  console.log('СБОЙ ТЕСТА: ' + ((e && e.stack) || e));
  process.exit(3);
});
