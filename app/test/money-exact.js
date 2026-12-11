/** Деньги показываются точно, без округления до «тыс» и «млн». */
const fs = require('fs');
const { VirtualConsole, JSDOM } = require('jsdom');
const html = fs.readFileSync(__dirname + '/../dist/index.html', 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const dom = new JSDOM(html, {
    url: 'https://pos.test/#/login', runScripts: 'dangerously', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('poskontrol_db_v1', JSON.stringify({ version: 1, users: [], points: [], categories: [], products: [], sales: [], stock: [], supplies: [], saleChanges: [], expenses: [], time: [], stockChecks: [], settings: {}, session: null }));
      w.matchMedia = w.matchMedia || function () { return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }; };
      w.fetch = () => Promise.reject(new Error('offline'));
    }
  });
  const w = dom.window;
  await wait(1500);

  const built = html + '\n' + fs.readdirSync(__dirname + '/../dist')
    .filter(f => /\.(js|css)$/.test(f)).map(f => fs.readFileSync(__dirname + '/../dist/' + f, 'utf8')).join('\n');

  const results = [
    ['34 850 показывается целиком', w.fmtCompact(34850) === '34 850'],
    ['7 200 не превращается в «7,2 тыс»', w.fmtCompact(7200) === '7 200'],
    ['1 500 000 без «млн»', w.fmtCompact(1500000) === '1 500 000'],
    ['мелочь не округляется до сотен', w.fmtCompact(1936) === '1 936'],
    ['в деньгах нигде нет «тыс»', built.indexOf("' тыс'") === -1 && built.indexOf("' млн'") === -1],
    ['сумма с валютой точная', w.fmtMoney(34850) === '34 850 ₸']
  ];

  let bad = 0;
  results.forEach(([n, c]) => { if (!c) bad++; console.log((c ? '  ✓ ' : '  ✗ ') + n); });
  console.log('\n=== Итог: ' + (results.length - bad) + ' успешно, ' + bad + ' с ошибками ===');
  process.exit(bad ? 1 : 0);
})();
