/* ============================================================
   Проверка встроенного сервера синхронизации (без браузера, чистый Node).

   Загружает настоящие src/core.js и src/api.js в изолированный контекст
   с заглушкой localStorage и проверяет:
     - адрес сервера уже есть в сборке, вводить его не нужно;
     - адрес можно осознанно отключить, и он не возвращается сам;
     - собственный адрес сохраняется, «Вернуть встроенный» работает;
     - проверка связи и запросы идут на встроенный адрес по умолчанию.

   Запуск: node test/server-default.js
   ============================================================ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  \u2713 ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  \u2717 ' + name + (extra ? ' — ' + extra : '')); }
}

/* ---------- песочница: localStorage переживает «перезагрузку» ---------- */
function makeEnv(store) {
  const memory = store || {};
  const calls = { fetch: [] };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    isFinite,
    isNaN,
    parseInt,
    parseFloat,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    AbortController,
    Blob,
    Response,
    localStorage: {
      getItem: (k) => (k in memory ? memory[k] : null),
      setItem: (k, v) => { memory[k] = String(v); },
      removeItem: (k) => { delete memory[k]; }
    },
    document: {
      documentElement: { setAttribute() {}, getAttribute() { return null; } },
      querySelector() { return null; },
      addEventListener() {},
      visibilityState: 'visible'
    },
    navigator: { userAgent: 'node', onLine: true },
    crypto: undefined,
    CustomEvent: function (type, init) { this.type = type; this.detail = (init || {}).detail; },
    fetch: function (url, options) {
      calls.fetch.push({ url: url, options: options || {} });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ ok: true, version: 'test', users: 3 }))
      });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = function () {};
  sandbox.window.removeEventListener = function () {};
  sandbox.window.dispatchEvent = function () {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'api.js'), 'utf8'), sandbox, { filename: 'api.js' });
  vm.runInContext('loadDB();', sandbox);
  return { sandbox, memory, calls };
}

const read = (env, expr) => vm.runInContext(expr, env.sandbox);
const run = (env, code) => vm.runInContext(code, env.sandbox);

(async function main() {
  console.log('\n=== Встроенный сервер синхронизации ===');

  /* ---------- 1. адрес уже в сборке ---------- */
  console.log('\n1. Адрес сервера встроен в приложение');
  const store = {};
  const env = makeEnv(store);
  const baked = read(env, 'APP_CONFIG.serverUrl');
  ok('в APP_CONFIG есть адрес сервера', !!baked, baked);
  ok('адрес по https', /^https:\/\//.test(baked));
  ok('тот же адрес видит api.js', read(env, 'POS_API.defaultServerUrl') === baked);
  ok('на чистом устройстве используется встроенный адрес',
    read(env, 'POS_API.serverConfig().url') === baked);
  ok('адрес помечен как встроенный', read(env, 'POS_API.isDefaultServer()') === true);
  ok('адрес не считается «отключённым»', read(env, 'POS_API.serverConfig().offlineOnly') === false);
  ok('без входа синхронизация не стартует', read(env, 'POS_API.isServerConfigured()') === false);
  ok('syncStatus знает про встроенный адрес',
    read(env, 'POS_API.syncStatus().defaultServer') === true && read(env, 'POS_API.syncStatus().defaultUrl') === baked);

  /* ---------- 2. проверка связи идёт на встроенный адрес ---------- */
  console.log('\n2. Проверка связи без ввода адреса');
  const health = await read(env, 'POS_API.testServer()');
  ok('health ответил ok', health && health.ok === true);
  ok('запрос ушёл на встроенный адрес',
    env.calls.fetch.length === 1 && env.calls.fetch[0].url === baked + '/api/health',
    env.calls.fetch.length ? env.calls.fetch[0].url : 'нет запроса');

  /* ---------- 3. вход включает синхронизацию на том же адресе ---------- */
  console.log('\n3. Вход на сервер');
  run(env, `POS_API.saveServerConfig({ token: 'test-token' })`);
  ok('сервер считается подключённым', read(env, 'POS_API.isServerConfigured()') === true);
  ok('адрес остался встроенным', read(env, 'POS_API.serverConfig().url') === baked);

  /* ---------- 4. собственный адрес ---------- */
  console.log('\n4. Свой сервер вместо встроенного');
  run(env, `POS_API.saveServerConfig({ url: 'https://my-pos.example.com/', token: '', user: null, lastSync: 0 })`);
  ok('адрес сохранён без хвостового слеша',
    read(env, 'POS_API.serverConfig().url') === 'https://my-pos.example.com',
    read(env, 'POS_API.serverConfig().url'));
  ok('адрес больше не встроенный', read(env, 'POS_API.isDefaultServer()') === false);
  ok('после перезагрузки остаётся свой адрес',
    read(makeEnv(store), 'POS_API.serverConfig().url') === 'https://my-pos.example.com');

  /* ---------- 5. «Вернуть встроенный» ---------- */
  console.log('\n5. Возврат встроенного сервера');
  run(env, 'POS_API.saveServerConfig({ url: POS_API.defaultServerUrl, token: "", user: null, lastSync: 0 })');
  ok('вернулся встроенный адрес',
    read(env, 'POS_API.serverConfig().url') === baked && read(env, 'POS_API.isDefaultServer()') === true);

  /* ---------- 6. осознанное отключение сервера ---------- */
  console.log('\n6. Отключение сервера (локальный режим)');
  run(env, `POS_API.saveServerConfig({ url: '', token: '', user: null, lastSync: 0 })`);
  ok('адрес пуст', read(env, 'POS_API.serverConfig().url') === '');
  ok('помечен как отключённый вручную', read(env, 'POS_API.serverConfig().offlineOnly') === true);
  ok('не помечен как встроенный', read(env, 'POS_API.isDefaultServer()') === false);

  const env2 = makeEnv(store); // «перезагрузка страницы» с тем же localStorage
  ok('после перезагрузки сервер не включается сам',
    read(env2, 'POS_API.serverConfig().url') === '');
  ok('локальный режим сохранён', read(env2, 'POS_API.syncStatus().offlineOnly') === true);

  /* ---------- 7. возврат из локального режима ---------- */
  console.log('\n7. Выход из локального режима');
  run(env2, 'POS_API.saveServerConfig({ url: POS_API.defaultServerUrl })');
  ok('встроенный сервер снова включён',
    read(env2, 'POS_API.serverConfig().url') === baked &&
    read(env2, 'POS_API.serverConfig().offlineOnly') === false);

  /* ---------- 8. мусор в конфиге не ломает адрес ---------- */
  console.log('\n8. Устойчивость конфига');
  const brokenStore = {};
  brokenStore['poskontrol_server'] = '{это не json';
  ok('битый конфиг → встроенный адрес',
    read(makeEnv(brokenStore), 'POS_API.serverConfig().url') === baked);

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})().catch(function (err) {
  console.error('\n\u2717 Исключение: ' + err.message);
  process.exit(1);
});
