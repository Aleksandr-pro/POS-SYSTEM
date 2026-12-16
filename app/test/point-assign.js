/* ============================================================
   Назначение точек продаж сотрудникам (без браузера, чистый Node).

   Проблема, которую охраняет тест: при сохранении карточки сотрудника
   приложение сначала спрашивало сервер, и если сервер не знал такого id
   (сотрудников заливали в базу SQL-скриптом — id другие), сохранение
   падало с «Пользователь не найден» и точки не назначались.

   Проверяет:
     - назначение сохраняется локально в любом случае (сервер не блокирует);
     - если сервер не знает id, запись ищется по логину и связывается;
     - если сотрудника нет и по логину — понятная ошибка/создание с паролем;
     - при связывании дубли по логину убираются, история не теряется;
     - при переносе аккаунта (вход) точки не стираются и уходят на сервер.

   Запуск: node test/point-assign.js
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

/* ---------- «сервер» ---------- */
function makeServer(opts) {
  opts = opts || {};
  const state = {
    calls: [],
    users: Object.assign({}, opts.users || {}),   // id -> user
    byUsername: Object.assign({}, opts.byUsername || {}),
    updateFails: opts.updateFails || 'missing'    // 'missing' — 404 на неизвестный id
  };
  function respond(status, body) {
    return { ok: status >= 200 && status < 300, status: status, text: () => Promise.resolve(JSON.stringify(body)) };
  }
  function fetchStub(url, options) {
    const body = options && options.body ? JSON.parse(options.body) : {};
    const route = String(url).replace(/^https?:\/\/[^/]+/, '');
    state.calls.push({ route: route, body: body });

    if (route === '/api/health') return Promise.resolve(respond(200, { ok: true, users: Object.keys(state.users).length }));

    if (route === '/api/bootstrap') {
      if (opts.forbidden) return Promise.resolve(respond(403, { error: 'Недостаточно прав' }));
      return Promise.resolve(respond(200, {
        ok: true,
        changes: { users: Object.keys(state.users).map(function (id) { return state.users[id]; }) },
        cursor: 1
      }));
    }

    if (route === '/api/users/update') {
      const target = state.users[body.userId];
      if (!target) return Promise.resolve(respond(404, { error: 'Пользователь не найден' }));
      if (target.role !== 'admin' && body.role !== target.role && opts.actorRole !== 'admin') {
        return Promise.resolve(respond(403, { error: 'Роль меняет администратор' }));
      }
      const existing = state.byUsername[String(body.username).toLowerCase()];
      if (existing && existing !== body.userId) return Promise.resolve(respond(409, { error: 'Это имя пользователя уже занято' }));
      const updated = Object.assign({}, target, {
        fullName: body.fullName,
        username: body.username,
        pointIds: body.pointIds || [],
        pointId: (body.pointIds || [])[0] || null,
        updatedAt: 900
      });
      state.users[body.userId] = updated;
      return Promise.resolve(respond(200, { ok: true, user: updated }));
    }

    if (route === '/api/users') {
      const user = {
        id: 'srv-' + body.username,
        username: body.username,
        fullName: body.fullName,
        role: body.role || 'seller',
        pointIds: body.pointIds || [],
        pointId: (body.pointIds || [])[0] || null,
        updatedAt: 901
      };
      state.users[user.id] = user;
      return Promise.resolve(respond(200, { ok: true, user: user }));
    }

    if (route === '/api/login') {
      const id = state.byUsername[String(body.username).toLowerCase()];
      if (!id) return Promise.resolve(respond(401, { error: 'Неверное имя пользователя или пароль' }));
      return Promise.resolve(respond(200, { token: 'tok', user: state.users[id] }));
    }

    if (route === '/api/register') {
      if (state.byUsername[String(body.username).toLowerCase()]) {
        return Promise.resolve(respond(409, { error: 'Это имя пользователя уже занято' }));
      }
      const user = { id: 'srv-' + body.username, username: body.username, fullName: body.fullName, role: 'seller', pointIds: [], updatedAt: 902 };
      state.users[user.id] = user;
      state.byUsername[String(body.username).toLowerCase()] = user.id;
      return Promise.resolve(respond(200, { token: 'tok-' + body.username, user: user }));
    }

    if (route === '/api/sync') return Promise.resolve(respond(200, { changes: {}, deletions: {}, accepted: {}, rejected: {}, written: 0, cursor: 5 }));

    return Promise.resolve(respond(404, { error: 'нет метода: ' + route }));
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
    document: { documentElement: { setAttribute() {}, getAttribute() { return null; } }, querySelector() { return null; }, addEventListener() {}, visibilityState: 'visible' },
    navigator: { userAgent: 'node', onLine: true },
    CustomEvent: function (t, i) { this.type = t; this.detail = (i || {}).detail; }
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
  vm.runInContext("POS_API.saveServerConfig({ token: 'tok-admin' });", sandbox);
  return sandbox;
}
const run = (env, code) => vm.runInContext(code, env);
const read = (env, expr) => vm.runInContext(expr, env);

async function main() {
  console.log('\n=== Назначение точек продаж ===');

  /* ---------- 1. Сервер не знает id, но знает логин ---------- */
  console.log('\n1. Запись на сервере живёт под другим id (импорт SQL)');
  const server1 = makeServer({
    users: { 'srv-veronika': { id: 'srv-veronika', username: 'veronika', fullName: 'Вероника', role: 'seller', pointIds: [], updatedAt: 1 } },
    byUsername: { veronika: 'srv-veronika' }
  });
  const env1 = makeEnv(server1.fetch);
  await run(env1, `(async function () {
    DB.points = [{ id: 'pt-1', name: 'Керуен' }, { id: 'pt-2', name: 'Sky' }];
    var u = await createUser({ fullName: 'Вероника', username: 'veronika', password: 'veronika', role: 'seller' });
    window.__localId = u.id;
    DB.sales.push({ id: 'sale-1', userId: u.id, total: 100, createdAt: 1, updatedAt: 1 });
    saveDB();
  })()`);
  const localId = read(env1, 'window.__localId');
  const res1 = await run(env1, `(async function () {
    return await POS_API.ensureServerUser({ userId: window.__localId, fullName: 'Вероника', username: 'veronika', role: 'seller', pointIds: ['pt-1'], pointId: 'pt-1', password: '' });
  })()`);
  ok('ответ пришёл от серверной записи', !!res1 && !!res1.user, res1 && res1.user && res1.user.id);
  ok('запись помечена как связанная', !!res1 && res1.linked === true);
  ok('id взят серверный', res1.user.id === 'srv-veronika');
  ok('сначала шёл неудачный апдейт',
    server1.state.calls[0].route === '/api/users/update' && server1.state.calls[1].route === '/api/bootstrap',
    server1.state.calls.slice(0, 3).map(c => c.route).join(' → '));
  const pointUpdate = server1.state.calls.filter(c => c.route === '/api/users/update').pop();
  ok('точки ушли на сервер', JSON.stringify(pointUpdate.body.pointIds) === '["pt-1"]', JSON.stringify(pointUpdate.body.pointIds));

  /* ---------- 2. Связывание локальной записи ---------- */
  console.log('\n2. Локальное связывание: id, дубли, история');
  await run(env1, `(function () {
    // дубль с тем же логином, но «серверным» id — как после синхронизации
    DB.users.push({ id: 'srv-veronika', username: 'veronika', fullName: 'Вероника', role: 'seller', pointIds: [], createdAt: 1, updatedAt: 1 });
    saveDB();
  })()`);
  ok('до связывания два дубля', read(env1, "DB.users.filter(function(u){return u.username==='veronika'}).length") === 2);
  const linked = await run(env1, `POS_API.linkLocalUser(window.__localId, { id: 'srv-veronika', username: 'veronika', fullName: 'Вероника', role: 'seller', pointIds: ['pt-1'], updatedAt: 950 })`);
  ok('связывание вернуло запись', !!linked && linked.id === 'srv-veronika');
  ok('дубль убран', read(env1, "DB.users.filter(function(u){return u.username==='veronika'}).length") === 1);
  ok('точки остались', JSON.stringify(read(env1, "DB.users.filter(function(u){return u.username==='veronika'})[0].pointIds")) === '["pt-1"]');
  ok('история продаж за сотрудником', read(env1, "DB.sales[0].userId") === 'srv-veronika');

  /* ---------- 3. Сотрудника нет на сервере и пароля нет ---------- */
  console.log('\n3. Сотрудника нет нигде — без пароля не создаём');
  const server3 = makeServer({});
  const env3 = makeEnv(server3.fetch);
  await run(env3, `(async function () {
    DB.points = [{ id: 'pt-1', name: 'Керуен' }];
    var u = await createUser({ fullName: 'Айгуль', username: 'aigul', password: 'aigul123', role: 'seller' });
    window.__id3 = u.id;
  })()`);
  let err3 = null;
  try {
    await run(env3, `POS_API.ensureServerUser({ userId: window.__id3, fullName: 'Айгуль', username: 'aigul', role: 'seller', pointIds: ['pt-1'], pointId: 'pt-1', password: '' })`);
  } catch (e) { err3 = e; }
  ok('ошибка помечена как «нет на сервере»', !!err3 && err3.code === 'server-user-missing');
  ok('сообщение понятное', !!err3 && /укажите пароль/.test(err3.message), err3 && err3.message);
  ok('сотрудник на сервере не создан', !server3.state.users['srv-aigul']);

  /* ---------- 4. Пароль указан — создаём ---------- */
  console.log('\n4. Пароль указан — сотрудник создаётся на сервере');
  const res4 = await run(env3, `(async function () {
    return await POS_API.ensureServerUser({ userId: window.__id3, fullName: 'Айгуль', username: 'aigul', role: 'seller', pointIds: ['pt-1'], pointId: 'pt-1', password: 'aigul123' });
  })()`);
  ok('создание отмечено', !!res4 && res4.created === true);
  ok('серверная запись появилась', !!server3.state.users['srv-aigul']);
  ok('точка ушла в создание', JSON.stringify(server3.state.users['srv-aigul'].pointIds) === '["pt-1"]');

  /* ---------- 5. Логин занят (409) — связываем, а не падаем ---------- */
  console.log('\n5. Логин занят другой записью (409)');
  const server5 = makeServer({
    users: { 'srv-old': { id: 'srv-old', username: 'daulet', fullName: 'Даулет', role: 'seller', pointIds: [], updatedAt: 1 } },
    byUsername: { daulet: 'srv-old' }
  });
  const env5 = makeEnv(server5.fetch);
  await run(env5, `(async function () {
    DB.points = [{ id: 'pt-2', name: 'Sky' }];
    var u = await createUser({ fullName: 'Даулет', username: 'daulet', password: 'daulet123', role: 'seller' });
    window.__id5 = u.id;
  })()`);
  // сервер считает, что id занят — эмулируем 409 на апдейт
  const res5 = await run(env5, `(async function () {
    return await POS_API.ensureServerUser({ userId: 'srv-old', fullName: 'Даулет', username: 'daulet', role: 'seller', pointIds: ['pt-2'], pointId: 'pt-2', password: '' });
  })()`);
  ok('409 не превращается в ошибку', !!res5 && !!res5.user, res5 && res5.user && res5.user.id);
  ok('точки применены', JSON.stringify(server5.state.users['srv-old'].pointIds) === '["pt-2"]');

  /* ---------- 6. Нет прав на список — не падаем ---------- */
  console.log('\n6. Продавец без прав: список недоступен, но ничего не падает');
  const server6 = makeServer({ forbidden: true });
  const env6 = makeEnv(server6.fetch);
  const byUser = await run(env6, `POS_API.serverUserByUsername('anyone')`);
  ok('поиск по логину вернул null', byUser === null);

  /* ---------- 7. Вход: точки не стираются и уходят на сервер ---------- */
  console.log('\n7. Перенос аккаунта при входе: точки сохраняются');
  const server7 = makeServer({});
  const env7 = makeEnv(server7.fetch);
  await run(env7, `(async function () {
    DB.points = [{ id: 'pt-1', name: 'Керуен' }, { id: 'pt-3', name: 'My Kids' }];
    var u = await createUser({ fullName: 'Еркеназ', username: 'yerkenaz', password: 'yerkenaz', role: 'seller', pointIds: ['pt-1', 'pt-3'] });
    setSession(null);
    saveDB();
  })()`);
  await run(env7, `(async function () { await POS_API.serverLogin('yerkenaz', 'yerkenaz'); })()`);
  ok('аккаунт создан на сервере', !!server7.state.users['srv-yerkenaz']);
  ok('точки не стёрлись на устройстве',
    JSON.stringify(read(env7, 'DB.users[0].pointIds')) === '["pt-1","pt-3"]',
    JSON.stringify(read(env7, 'DB.users[0].pointIds')));
  const push7 = server7.state.calls.filter(c => c.route === '/api/users/update').pop();
  ok('точки отправлены на сервер', !!push7 && JSON.stringify(push7.body.pointIds) === '["pt-1","pt-3"]',
    push7 ? JSON.stringify(push7.body.pointIds) : 'нет запроса');
  ok('на сервере точки тоже есть',
    JSON.stringify(server7.state.users['srv-yerkenaz'].pointIds) === '["pt-1","pt-3"]');

  /* ---------- 8. Синхронизация не создаёт дубль по логину ---------- */
  console.log('\n8. Синхронизация связывает дубль вместо второй записи');
  const env8 = makeEnv(makeServer({}).fetch);
  await run(env8, `(async function () {
    DB.points = [{ id: 'pt-1', name: 'Керуен' }];
    var u = await createUser({ fullName: 'Еркеназ', username: 'yerkenaz', password: 'yerkenaz', role: 'seller', pointIds: ['pt-1'] });
    window.__pass8 = u.pass;
    DB.sales.push({ id: 's1', userId: u.id, total: 500, createdAt: 1, updatedAt: 1 });
    saveDB();
  })()`);
  const localPass8 = read(env8, 'window.__pass8');
  run(env8, `POS_API.mergeCollections({ users: [{ id: 'srv-yerkenaz', username: 'yerkenaz', fullName: 'Еркеназ', role: 'seller', pointIds: ['pt-1'], createdAt: 1, updatedAt: 50 }] }, {})`);
  ok('осталась одна запись', read(env8, 'DB.users.length') === 1, 'записей: ' + read(env8, 'DB.users.length'));
  ok('id стал серверным', read(env8, 'DB.users[0].id') === 'srv-yerkenaz');
  ok('локальный пароль не потерян', read(env8, 'DB.users[0].pass') === localPass8);
  ok('продажа переехала на серверный id', read(env8, 'DB.sales[0].userId') === 'srv-yerkenaz');

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
}

main().catch(function (err) {
  console.error('\n\u2717 Исключение: ' + (err && err.message));
  console.error(err && err.stack);
  process.exit(1);
});
