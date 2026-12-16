/**
 * Отчёты не показывают «вчерашнюю» картину: при открытии панели/аналитики/
 * изменений подтягиваются новые продажи (только они, инкрементально).
 */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const now = Date.now();
  const db = {
    version: 1,
    users: [{ id: 'u_a', username: 'o', fullName: 'В', role: 'admin', createdAt: 1, passHash: 'x' }],
    points: [{ id: 'p1', name: 'Керуен' }],
    categories: [{ id: 'c1', name: 'Гипс' }],
    products: [{ id: 'pr1', name: 'Ф', price: 500, pointIds: ['p1'], createdAt: 1 }],
    sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [],
    settings: { companyName: 'POS', importedRanges: [] },
    session: { userId: 'u_a', at: now }
  };
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/dashboard', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify(db));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
    }
  });
  const w = dom.window;
  await wait(1600);

  const calls = [];
  w.fetch = async (url, opts) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path: path.split('?')[0], body: opts && opts.body ? JSON.parse(opts.body) : null });
    const payload = path.indexOf('/api/ping') === 0
      ? { ok: true, v: 10, d: 0, catalog: '5', collections: {} }
      : path.indexOf('/api/catalog-version') === 0
        ? { ok: true, v: '5' }
        : { ok: true, cursor: 10, version: { v: 10, d: 0 }, accepted: {}, rejected: {}, written: 0, hasMore: false, changes: {}, deletions: {} };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  w.POS_API.saveServerConfig({ url: 'https://srv.test', token: 't', autoSync: false, lastSync: 0, lastPullAt: Date.now() });

  w.location.hash = '#/dashboard';
  w.dispatchEvent(new w.Event('hashchange'));
  await wait(1800);

  const pull = calls.find(c => c.path === '/api/sync' && c.body && c.body.only);
  const results = [
    ['панель сама забирает новые продажи', !!pull && pull.body.only.indexOf('sales') !== -1],
    ['забирает и изменения/расходы/смены', !!pull &&
      pull.body.only.indexOf('saleChanges') !== -1 && pull.body.only.indexOf('expenses') !== -1 && pull.body.only.indexOf('time') !== -1],
    ['запрос инкрементальный, без полной выборки', !!pull && !pull.body.full],
    ['без лишних справочников в этом запросе', !!pull && pull.body.only.indexOf('users') === -1]
  ];

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');
  results.push(['обновление отчётов не чаще 3 минут', built.indexOf('Date.now() - salesFreshAt < 180000') !== -1]);
  results.push(['покрыты панель, аналитика и изменения',
    built.indexOf("page !== 'dashboard' && page !== 'analytics' && page !== 'changes'") !== -1]);
  results.push(['счётчик неотправленного виден в шапке', built.indexOf('pendingCount()') !== -1]);

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
