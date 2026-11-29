/* ============================================================
   Перенос старых локальных аккаунтов на сервер (без браузера, чистый Node).

   Проверяет главное обещание: человеку не нужно создавать аккаунт заново —
   достаточно войти прежним логином и паролем.

   Загружает настоящие src/core.js и src/api.js в изолированный контекст,
   подменяет fetch «сервером» и проверяет:
     - вход при отсутствии пользователя на сервере → аккаунт создаётся там сам;
     - пароль и логин остаются прежними, роль на устройстве не понижается;
     - неверный пароль → никакого создания аккаунта;
     - логин занят на сервере другим паролем → понятная ошибка, вход локальный;
     - adopt:false (вход из настроек) не создаёт аккаунт молча.

   Запуск: node test/server-adopt.js
   ============================================================ */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

const SRC = path.join(__dirname, '..', 'src');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  \u2713 ' + name + (extra ? ' — ' + extra : '')); }
  else { failed++; console.log('  \u2717 ' + name + (extra ? ' — ' + extra : '')); }
}

/* ---------- «сервер»: руки задают ответы на /api/login и /api/register ---------- */
function makeServer(behaviour) {
  const state = { calls: [], users: Object.assign({}, behaviour.users || {}) };
  function respond(status, body) {
    return { ok: status >= 200 && status < 300, status: status, text: () => Promise.resolve(JSON.stringify(body)) };
  }
  function fetchStub(url, options) {
    const body = options && options.body ? JSON.parse(options.body) : {};
    state.calls.push({ url: url, method: (options && options.method) || 'GET', body: body });
    const route = url.replace(/^https?:\/\/[^/]+/, '');

    if (route === '/api/health') return Promise.resolve(respond(200, { ok: true, version: 'test', users: Object.keys(state.users).length }));

    if (route === '/api/login') {
      const stored = state.users[body.username];
      if (!stored || stored.password !== body.password) {
        return Promise.resolve(respond(401, { error: 'Неверное имя пользователя или пароль' }));
      }
      return Promise.resolve(respond(200, { token: 'token-' + body.username, user: stored.user }));
    }

    if (route === '/api/register') {
      if (state.users[body.username]) return Promise.resolve(respond(409, { error: 'Это имя пользователя уже занято' }));
      const created = {
        id: 'srv-' + body.username,
        username: body.username,
        fullName: body.fullName,
        role: behaviour.registerRole || 'seller',
        createdAt: 1,
        updatedAt: 1
      };
      state.users[body.username] = { password: body.password, user: created };
      return Promise.resolve(respond(200, { token: 'token-' + body.username, user: created }));
    }

    if (route === '/api/sync') {
      return Promise.resolve(respond(200, { changes: {}, deletions: {}, accepted: {}, rejected: {}, written: 0, cursor: 1000 }));
    }

    return Promise.resolve(respond(404, { error: 'нет такого метода: ' + route }));
  }
  return { state, fetch: fetchStub };
}

/* ---------- песочница ---------- */
function makeEnv(fetchStub) {
  const store = {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, isFinite, isNaN, parseInt, parseFloat, Number, String, Array, Object, RegExp, Error, Promise,
    AbortController, TextEncoder, isSecureContext: true,
    crypto: nodeCrypto.webcrypto,
    fetch: fetchStub,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    },
    document: {
      documentElement: { setAttribute() {}, getAttribute() { return null; } },
      querySelector() { return null; }, addEventListener() {}, visibilityState: 'visible'
    },
    navigator: { userAgent: 'node', onLine: true },
    CustomEvent: function (type, init) { this.type = type; this.detail = (init || {}).detail; }
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = function () {};
  sandbox.window.removeEventListener = function () {};
  sandbox.window.dispatchEvent = function () {};
  sandbox.toast = function () {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'api.js'), 'utf8'), sandbox, { filename: 'api.js' });
  vm.runInContext('loadDB();', sandbox);
  return sandbox;
}

const run = (env, code) => vm.runInContext(code, env);
const read = (env, expr) => vm.runInContext(expr, env);

async function main() {
  console.log('\n=== Перенос старых аккаунтов на сервер ===');

  /* ---------- 1. Пользователя нет на сервере, но он есть на устройстве ---------- */
  console.log('\n1. Вход старым логином: сервер создаёт аккаунт сам');
  const server = makeServer({});
  const env = makeEnv(server.fetch);
  await run(env, `(async function () {
    var u = await createUser({ fullName: 'Юлия Иванова', username: 'yulia', password: 'yulia123' });
    setSession(null);
    window.__localId = u.id;
  })()`);

  // старая история на устройстве: продажа и смена ссылаются на локальный id
  run(env, `(function () {
    var id = DB.users[0].id;
    DB.sales.push({ id: 'sale-old', userId: id, total: 1500, createdAt: 1, updatedAt: 1 });
    DB.expenses.push({ id: 'exp-old', userId: id, amount: 200, createdAt: 1, updatedAt: 1 });
    DB.time.push({ id: 'time-old', userId: id, date: '2026-11-01', inAt: 1, outAt: 2 });
    saveDB();
  })()`);
  const localId = read(env, 'DB.users[0].id');

  const localPass = read(env, 'DB.users[0].pass');
  ok('локальный пароль хранится хешем', /^(sha|fb):/.test(localPass), localPass.slice(0, 10) + '…');
  ok('на сервере пользователя пока нет', !server.state.users['yulia']);

  let adoptedInfo = null;
  const logged = await run(env, `(async function () {
    return await POS_API.serverLogin('yulia', 'yulia123', { onAdopt: function (i) { window.__adopted = i; } });
  })()`);
  adoptedInfo = read(env, 'window.__adopted');

  ok('вход выполнен', !!logged && logged.username === 'yulia');
  ok('аккаунт создан на сервере', !!server.state.users['yulia']);
  ok('пароль на сервере тот же', server.state.users['yulia'].password === 'yulia123');
  ok('сервер получил именно регистрацию',
    server.state.calls.filter(c => c.url.indexOf('/api/register') !== -1).length === 1);
  ok('сначала была попытка обычного входа',
    server.state.calls[0].url.indexOf('/api/login') !== -1);
  ok('UI узнал о переносе', !!adoptedInfo, adoptedInfo && ('локальная роль: ' + adoptedInfo.local.role));
  ok('токен сервера сохранён', read(env, 'POS_API.serverConfig().token') === 'token-yulia');
  ok('адрес остался встроенным', read(env, 'POS_API.isDefaultServer()') === true);
  ok('аккаунт не раздвоился', read(env, 'DB.users.length') === 1, 'пользователей: ' + read(env, 'DB.users.length'));
  ok('id заменился на серверный', read(env, 'DB.users[0].id') === 'srv-yulia');
  ok('сессия открыта', read(env, 'DB.session && DB.session.userId') === 'srv-yulia');
  ok('старая продажа осталась за сотрудником', read(env, "DB.sales[0].userId") === 'srv-yulia',
    read(env, "DB.sales[0].userId") + ' вместо ' + localId);
  ok('старый расход тоже', read(env, "DB.expenses[0].userId") === 'srv-yulia');
  ok('смена в табеле тоже', read(env, "DB.time[0].userId") === 'srv-yulia');

  /* ---------- 2. Роль на устройстве не понижается ---------- */
  console.log('\n2. Права администратора при переносе не теряются');
  const server2 = makeServer({ registerRole: 'seller' });
  const env2 = makeEnv(server2.fetch);
  await run(env2, `(async function () {
    var u = await createUser({ fullName: 'Владелец', username: 'owner', password: 'owner123', role: 'admin' });
    setSession(null);
  })()`);
  ok('на устройстве роль admin', read(env2, 'DB.users[0].role') === 'admin');
  await run(env2, `(async function () {
    return await POS_API.serverLogin('owner', 'owner123', { onAdopt: function (i) { window.__adopted2 = i; } });
  })()`);
  ok('сервер выдал seller', server2.state.users['owner'].user.role === 'seller');
  ok('на устройстве остался admin', read(env2, 'DB.users[0].role') === 'admin');
  const info2 = read(env2, 'window.__adopted2');
  ok('UI предупредят о разнице ролей', !!info2 && info2.keptRole === true);

  /* ---------- 3. Неверный пароль — аккаунт не создаём ---------- */
  console.log('\n3. Неверный пароль ничего не создаёт');
  const server3 = makeServer({});
  const env3 = makeEnv(server3.fetch);
  await run(env3, `(async function () { await createUser({ fullName: 'Айгуль', username: 'aigul', password: 'aigul123' }); setSession(null); })()`);
  let err3 = null;
  try {
    await run(env3, `POS_API.serverLogin('aigul', 'неверный')`);
  } catch (e) { err3 = e; }
  ok('вход отклонён', !!err3 && err3.status === 401, err3 && err3.message);
  ok('регистрации не было', server3.state.calls.filter(c => c.url.indexOf('/api/register') !== -1).length === 0);
  ok('пользователя на сервере нет', !server3.state.users['aigul']);

  /* ---------- 4. Логин занят на сервере другим паролем ---------- */
  console.log('\n4. Логин занят на сервере с другим паролем');
  const server4 = makeServer({ users: { daulet: { password: 'старый-пароль', user: { id: 'srv-daulet', username: 'daulet', fullName: 'Даулет', role: 'seller' } } } });
  const env4 = makeEnv(server4.fetch);
  await run(env4, `(async function () { await createUser({ fullName: 'Даулет', username: 'daulet', password: 'новый123' }); setSession(null); })()`);
  let err4 = null;
  try { await run(env4, `POS_API.serverLogin('daulet', 'новый123')`); } catch (e) { err4 = e; }
  ok('ошибка помечена как «логин занят»', !!err4 && err4.code === 'username-taken');
  ok('сообщение понятное', !!err4 && /сбросить пароль/.test(err4.message), err4 && err4.message);
  ok('пароль на сервере не перезаписан', server4.state.users['daulet'].password === 'старый-пароль');
  ok('локальный вход при этом работает',
    (await run(env4, `(async function () { try { var u = await loginUser('daulet', 'новый123'); return u.username; } catch (e) { return 'нет'; } })()`)) === 'daulet');

  /* ---------- 5. adopt:false — молча ничего не создаём ---------- */
  console.log('\n5. Отключаемая автоподстановка');
  const server5 = makeServer({});
  const env5 = makeEnv(server5.fetch);
  await run(env5, `(async function () { await createUser({ fullName: 'Ержан', username: 'erzhan', password: 'erzhan123' }); setSession(null); })()`);
  let err5 = null;
  try { await run(env5, `POS_API.serverLogin('erzhan', 'erzhan123', { adopt: false })`); } catch (e) { err5 = e; }
  ok('вход отклонён как раньше', !!err5 && err5.status === 401);
  ok('аккаунт не создан', !server5.state.users['erzhan']);

  /* ---------- 6. Второй вход: обычный, без создания ---------- */
  console.log('\n6. Повторный вход уже без переноса');
  const before = server.state.calls.length;
  let adoptedAgain = null;
  await run(env, `(async function () {
    await POS_API.serverLogin('yulia', 'yulia123', { onAdopt: function (i) { window.__again = i; } });
  })()`);
  adoptedAgain = read(env, 'window.__again');
  ok('второй раз без переноса', adoptedAgain === undefined || adoptedAgain === null);
  ok('регистраций не добавилось',
    server.state.calls.slice(before).filter(c => c.url.indexOf('/api/register') !== -1).length === 0);
  ok('вход через /api/login', server.state.calls.slice(before)[0].url.indexOf('/api/login') !== -1);

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
}

main().catch(function (err) {
  console.error('\n\u2717 Исключение: ' + (err && err.message));
  console.error(err && err.stack);
  process.exit(1);
});
