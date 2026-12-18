/**
 * Обновление на телефоне: уведомление, обратный отсчёт и блокировка.
 *
 * Проверяем поведение, а не «на глаз»:
 *  1. вышла новая версия → сверху полоса с номером версии и кнопкой;
 *  2. во время отсчёта приложение работает (разделы открываются);
 *  3. отсчёт кончился → блокирующий экран: закрыть нельзя, меню не реагирует;
 *  4. кнопка «Обновить» считается попыткой (после трёх появляется выход);
 *  5. версия та же / старее / нет сети / компьютер → ничего не показываем;
 *  6. необязательное обновление (forced: false) → только полоса, без блокировки.
 *
 * Запуск: cd app && node test/update-notice.js
 * Коды выхода: 0 — всё сошлось, 1 — есть падения, 2 — нет сборки/зависимостей.
 */
const fs = require('fs');
const path = require('path');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  console.error('Нужен jsdom: PUPPETEER_SKIP_DOWNLOAD=1 npm i --no-save jsdom');
  process.exit(2);
}

const distPath = path.join(__dirname, '..', 'dist', 'index.html');
if (!fs.existsSync(distPath)) {
  console.error('Нет сборки: cd app && python3 build.py');
  process.exit(2);
}
const html = fs.readFileSync(distPath, 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

const ANDROID = 'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

function makeDB() {
  const now = Date.now();
  return {
    version: 1,
    users: [{ id: 'u_admin', username: 'owner', fullName: 'Владелец Сети', role: 'admin', createdAt: 1 }],
    points: [{ id: 'pt1', name: 'Керуен', address: 'Абая 1' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'p1', name: 'Фигурка', price: 1500, pointIds: ['pt1'], createdAt: 1 }],
    stock: [{ id: 'st1', pointId: 'pt1', productId: 'p1', qty: 20 }],
    sales: [],
    supplies: [], expenses: [], time: [], stockChecks: [], saleChanges: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_admin', at: now }
  };
}

/**
 * boot({ manifest, userAgent, fetchMode })
 * manifest — что «отдаёт сайт» в version.json (null — сеть недоступна, 'reject' — обрыв).
 */
async function boot(opts) {
  opts = opts || {};
  const db = makeDB();
  const dom = new JSDOM(html, {
    url: 'https://pos.test/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      // jsdom 31 не применяет опцию userAgent — подставляем сами
      Object.defineProperty(w.navigator, 'userAgent', { configurable: true, get: () => opts.userAgent || ANDROID });
      if (opts.native) {
        // APK: нативная оболочка Android с мостом openUrl
        w.AndroidPos = { openUrl: (url) => { if (opts.onOpen) opts.onOpen(url); } };
      }
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.scrollTo = () => {};
      w.fetch = async (url) => {
        const u = String(typeof url === 'string' ? url : (url && url.url) || '');
        if (u.indexOf('version.json') !== -1) {
          if (opts.manifest === 'reject') throw new Error('нет сети');
          if (!opts.manifest) return { ok: false, status: 503, json: async () => ({ ok: false }), text: async () => '' };
          return { ok: true, status: 200, json: async () => opts.manifest, text: async () => JSON.stringify(opts.manifest) };
        }
        return { ok: false, status: 503, headers: { get: () => 'application/json' }, json: async () => ({ ok: false }), text: async () => '' };
      };
      if (opts.rejectFetch) {
        w.fetch = async () => { throw new Error('нет сети'); };
      }
    }
  });
  const w = dom.window;
  await wait(opts.warmup || 2600);
  return w;
}

function manifest(over) {
  return Object.assign({
    app: 'pos-kontrol',
    version: '9.9.9',
    forced: true,
    graceSec: 2,
    notes: 'Тестовое обновление',
    apk: 'https://example.org/POS-Kontrol-9.9.9.apk',
    page: 'https://pos-kontrol.vercel.app/'
  }, over || {});
}

let passed = 0;
let failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  console.log('\n=== Обновление на телефоне: уведомление и блокировка ===');

  /* ---------- 1. Новая версия: полоса, отсчёт, блокировка ---------- */
  {
    const w = await boot({ manifest: manifest({ graceSec: 4 }) });
    const runtime = w.eval('window.POSUpdate ? window.POSUpdate.state() : null');
    ok('проверка обновления запустилась', !!runtime && runtime.started === true, JSON.stringify(runtime && { started: runtime.started, latest: runtime.latest }));
    ok('телефон определяется как мобильный', runtime && runtime.mobile === true);

    const banner = w.document.getElementById('updateBanner');
    ok('сверху появилась полоса обновления', !!banner);
    const bannerText = banner ? banner.textContent : '';
    ok('в полосе номер новой версии', /9\.9\.9/.test(bannerText), bannerText.replace(/\s+/g, ' ').slice(0, 90));
    ok('в полосе кнопка «Обновить»', !!(banner && banner.querySelector('[data-upd="apply"]')));
    ok('виден обратный отсчёт', /Осталось/.test(bannerText), (bannerText.match(/Осталось\s*[0-9:]+/) || [''])[0]);
    ok('в полосе сказано: работать можно только после обновления',
      /только после обновления/i.test(bannerText));

    // во время отсчёта работать можно
    w.location.hash = '#/cash';
    await wait(500);
    ok('во время отсчёта разделы открываются', w.location.hash === '#/cash' && !w.document.getElementById('updateBlock'), w.location.hash);
    ok('данные на месте, пока идёт отсчёт', w.eval('DB.products.length') === 1);

    // отсчёт закончился
    await wait(4200);
    const overlay = w.document.getElementById('updateBlock');
    ok('после отсчёта экран заблокирован', !!overlay);
    const blockText = overlay ? overlay.textContent : '';
    ok('на экране объяснение и версии', /Нужно обновить приложение/.test(blockText) && /9\.9\.9/.test(blockText), blockText.replace(/\s+/g, ' ').slice(0, 80));
    ok('нет кнопки закрытия', !(overlay && overlay.querySelector('[data-close], .icon-btn')));
    ok('есть кнопка «Обновить сейчас»', !!(overlay && overlay.querySelector('#updateNow')));
    ok('полоса обновления убрана (её заменил экран)', !w.document.getElementById('updateBanner'));

    // меню под блокировкой не реагирует
    const before = w.location.hash;
    const navBtn = w.document.querySelector('[data-nav="products"]');
    if (navBtn) navBtn.click();
    await wait(400);
    ok('меню под блокировкой не работает', w.location.hash === before, before + ' → ' + w.location.hash);
    const stillThere = !!w.document.getElementById('updateBlock');
    ok('блокировка не снимается кликом', stillThere);

    // попытка обновления считается
    w.eval('window.POSUpdate.apply()');
    await wait(200);
    const after = w.eval('window.POSUpdate.state()');
    ok('нажатие «Обновить» засчитано как попытка', after.attempts === 1, 'попыток: ' + after.attempts);
    w.eval('window.POSUpdate.apply()');
    w.eval('window.POSUpdate.apply()');
    await wait(200);
    ok('после трёх попыток появляется выход «продолжить на 30 минут»',
      !!w.document.querySelector('#updateBlock [data-upd="snooze"]'));
    w.eval('window.POSUpdate.snooze()');
    await wait(200);
    ok('выход снимает блокировку', !w.document.getElementById('updateBlock') && w.eval('window.POSUpdate.state().blocked') === false);
  }

  /* ---------- 1б. APK: скачивание файла через нативную оболочку ---------- */
  {
    const opened = [];
    const w = await boot({
      manifest: manifest({ version: '9.9.11', graceSec: 0, apkDrive: 'https://drive.google.com/uc?export=download&id=TESTID' }),
      native: true,
      onOpen: (url) => opened.push(url)
    });
    const overlay = w.document.getElementById('updateBlock');
    ok('APK: блокировка сразу (без отсчёта)', !!overlay);
    const text = overlay ? overlay.textContent : '';
    ok('APK: кнопка «Скачать обновление»', /Скачать обновление/.test(text), text.replace(/\s+/g, ' ').slice(0, 70));
    ok('APK: сказано открыть файл и нажать «Установить»', /Установить/.test(text));
    const btn = w.document.querySelector('#updateBlock #updateNow');
    if (btn) btn.click();
    await wait(200);
    ok('APK: ссылка ушла в браузер телефона', opened.length === 1 && opened[0] === 'https://example.org/POS-Kontrol-9.9.9.apk', opened[0] || 'нет вызова');
    const driveBtn = w.document.querySelector('#updateBlock [data-upd="open-apk"]');
    ok('APK: есть запасная кнопка «Скачать с Google Диска»', !!driveBtn);
    if (driveBtn) driveBtn.click();
    await wait(200);
    ok('APK: запасная кнопка ведёт на Диск', opened.length === 2 && /drive\.google\.com/.test(opened[1]), opened[1] || 'нет вызова');
  }

  /* ---------- 2. iPhone: то же уведомление ---------- */
  {
    const w = await boot({ manifest: manifest({ version: '9.9.10', graceSec: 5 }), userAgent: IPHONE });
    ok('на iPhone полоса тоже есть', !!w.document.getElementById('updateBanner'));
    ok('на iPhone версия в полосе', /9\.9\.10/.test((w.document.getElementById('updateBanner') || {}).textContent || ''));
  }

  /* ---------- 3. Версия та же — тишина ---------- */
  {
    const w = await boot({ manifest: manifest({ version: w_version_of_build() }) });
    ok('та же версия: полосы нет', !w.document.getElementById('updateBanner'));
    ok('та же версия: блокировки нет', !w.document.getElementById('updateBlock'));
  }

  /* ---------- 4. Версия старее — тишина ---------- */
  {
    const w = await boot({ manifest: manifest({ version: '3.0.1' }) });
    ok('старая версия на сайте: полосы нет', !w.document.getElementById('updateBanner'));
  }

  /* ---------- 5. Нет сети — работаем ---------- */
  {
    const w = await boot({ manifest: 'reject' });
    ok('без сети: полосы нет', !w.document.getElementById('updateBanner'));
    w.location.hash = '#/cash';
    await wait(500);
    ok('без сети: приложение работает', w.location.hash === '#/cash' && !w.document.getElementById('updateBlock'));
  }

  /* ---------- 6. Компьютер — уведомление не показываем ---------- */
  {
    const w = await boot({ manifest: manifest(), userAgent: DESKTOP });
    const st = w.eval('window.POSUpdate ? window.POSUpdate.state() : null');
    ok('на компьютере устройство не мобильное', st && st.mobile === false);
    ok('на компьютере полосы нет', !w.document.getElementById('updateBanner'));
  }

  /* ---------- 7. Необязательное обновление — без блокировки ---------- */
  {
    const w = await boot({ manifest: manifest({ forced: false, graceSec: 1 }) });
    ok('необязательное: полоса есть', !!w.document.getElementById('updateBanner'));
    ok('необязательное: кнопка «Обновить» есть', !!w.document.querySelector('#updateBanner [data-upd="apply"]'));
    await wait(2000);
    ok('необязательное: блокировки нет', !w.document.getElementById('updateBlock'));
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===\n');
  process.exit(failed ? 1 : 0);
})().catch(e => {
  console.error('исключение теста: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

function w_version_of_build() {
  const m = html.match(/version:\s*'([0-9.]+)'/);
  return m ? m[1] : '0.0.0';
}
