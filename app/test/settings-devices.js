/**
 * Настройки → «Устройства и версии»: администратор нажимает кнопку и видит,
 * на какой версии каждое устройство. Видны и старые — их надо обновить.
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'owner', fullName: 'Владелец', role: 'admin', createdAt: 1, passHash: 'x' }],
    points: [{ id: 'p1', name: 'Гипс • Skay' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Фигурка', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/settings', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      window.matchMedia = window.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;
  await wait(1800);

  const asked = [];
  w.fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    asked.push(path);
    const payload = path.startsWith('/api/devices')
      ? { ok: true, count: 2, devices: [
          { id: 'dev-1', username: 'owner', role: 'admin', version: '3.6.9', platform: 'Android', lastSeen: now - 60000 },
          { id: 'dev-2', username: 'seller1', role: 'seller', version: w.POS_API.appVersion(), platform: 'Windows', lastSeen: now - 3600000 }
        ] }
      : { ok: true };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 'test-token', autoSync: false });

  w.location.hash = '#/settings';
  await wait(600);
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(800);

  const btn = w.document.querySelector('#srvDevices');
  const results = [];
  results.push(['кнопка «Устройства и версии» есть у администратора', !!btn]);

  if (btn) {
    btn.dispatchEvent(new w.Event('click'));
    await wait(500);
    const out = w.document.querySelector('#srvDevicesOut');
    const text = out ? out.textContent : '';
    results.push(['список запрошен у сервера', asked.some(p => p.startsWith('/api/devices'))]);
    results.push(['видно имя сотрудника', text.indexOf('seller1') !== -1]);
    results.push(['видна версия устройства', text.indexOf('3.6.9') !== -1]);
    results.push(['старая версия отмечена предупреждением', /со старой версией/.test(text)]);
  }

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
