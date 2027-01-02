/**
 * POS Контроль — API на Cloudflare Workers + D1.
 * Один файл, без зависимостей. Разворачивается вставкой в редактор Worker
 * или командой `wrangler deploy`.
 *
 * Переменные окружения:
 *   DB          — привязка D1 (обязательно)
 *   JWT_SECRET  — секрет подписи токенов (обязательно, длинная случайная строка)
 *   APP_VERSION — необязательно
 */

const API_VERSION = '1.2.2';
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;      // 30 дней
const MAX_BODY_BYTES = 2 * 1024 * 1024;           // 2 МБ на запрос синхронизации
const SYNC_OVERLAP_MS = 10 * 60 * 1000;           // перекрытие по времени при выборке
const PULL_LIMIT = 200;                    // меньше строк на запрос — меньше расход лимита D1

const COLLECTIONS = ['users', 'points', 'categories', 'products', 'stock', 'supplies', 'sales', 'saleChanges', 'expenses', 'time', 'stockChecks', 'settings'];
const SELLER_COLLECTIONS = ['sales', 'saleChanges', 'expenses', 'time', 'stock', 'stockChecks'];
const DEV_FORBIDDEN_COLLECTIONS = ['sales', 'expenses'];

/* ============================ утилиты ============================ */

const enc = new TextEncoder();

function json(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }, extraHeaders || {})
  });
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function withCors(response, request) {
  const headers = new Headers(response.headers);
  const extra = corsHeaders(request);
  Object.keys(extra).forEach(function (k) { headers.set(k, extra[k]); });
  return new Response(response.body, { status: response.status, headers: headers });
}

function b64urlEncode(bytes) {
  let binary = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const binary = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomToken(bytes) {
  const buf = new Uint8Array(bytes || 16);
  crypto.getRandomValues(buf);
  return b64urlEncode(buf);
}

function uid(prefix) {
  return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + randomToken(6);
}

function nowMs() { return Date.now(); }

/* ============================ пароли ============================ */

/**
 * Пароль «перчится» HMAC-SHA256 с серверным секретом JWT_SECRET,
 * затем растягивается PBKDF2-SHA256.
 *
 * Почему 10 000 итераций, а не 100 000: бесплатный тариф Workers даёт 10 мс CPU
 * на запрос, а 100 000 итераций занимают ~23 мс — вход падает с ошибкой 1102.
 * Секретный «перец» компенсирует короткую растяжку: без JWT_SECRET по украденной
 * базе пароли не перебрать. Формат pbkdf2$<итерации>$<соль>$<хеш> хранит число
 * итераций, поэтому стоимость можно поднять позже без сброса паролей.
 */
const PBKDF2_ITERATIONS = 10000;

async function pepperPassword(password, env) {
  if (!env || !env.JWT_SECRET) throw new Error('Не задан секрет JWT_SECRET');
  const secret = env.JWT_SECRET;
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(String(password)));
  return new Uint8Array(mac);
}

async function pbkdf2Bits(passwordBytes, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
}

async function hashPassword(password, env) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const peppered = await pepperPassword(password, env);
  const bits = await pbkdf2Bits(peppered, salt, PBKDF2_ITERATIONS);
  return 'pbkdf2$' + PBKDF2_ITERATIONS + '$' + b64urlEncode(salt) + '$' + b64urlEncode(bits);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password, stored, env) {
  if (!stored || stored.indexOf('pbkdf2$') !== 0) return false;
  const parts = stored.split('$');
  const iterations = parseInt(parts[1], 10);
  if (!iterations || iterations > 100000) return false;
  const salt = b64urlDecode(parts[2]);
  const expected = parts[3];
  const peppered = await pepperPassword(password, env);
  const bits = await pbkdf2Bits(peppered, salt, iterations);
  return timingSafeEqual(b64urlEncode(bits), expected);
}

/* ============================ токены ============================ */

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signToken(payload, secret) {
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const data = header + '.' + body;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return data + '.' + b64urlEncode(sig);
}

async function verifyToken(token, secret) {
  if (!token || token.split('.').length !== 3) return null;
  const parts = token.split('.');
  const data = parts[0] + '.' + parts[1];
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify('HMAC', key, b64urlDecode(parts[2]), enc.encode(data));
  if (!valid) return null;
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch (e) {
    return null;
  }
  if (!payload || !payload.exp || payload.exp < Math.floor(nowMs() / 1000)) return null;
  return payload;
}

/* ============================ D1 helpers ============================ */

async function getUserRecord(env, id) {
  const row = await env.DB.prepare(
    "SELECT id, data, updated_at, deleted_at FROM records WHERE collection='users' AND id=?"
  ).bind(id).first();
  if (!row || row.deleted_at) return null;
  try {
    const user = JSON.parse(row.data);
    user.updatedAt = row.updated_at;
    return user;
  } catch (e) {
    return null;
  }
}

async function findUserByUsername(env, username) {
  const row = await env.DB.prepare(
    "SELECT id, data FROM records WHERE collection='users' AND lower(json_extract(data,'$.username'))=lower(?) AND deleted_at IS NULL LIMIT 1"
  ).bind(String(username || '').trim()).first();
  if (!row) return null;
  try {
    return JSON.parse(row.data);
  } catch (e) {
    return null;
  }
}

/**
 * Только количества записей по коллекциям — без имён, сумм и прочих данных.
 * Нужно, чтобы за минуту понять, что реально лежит в базе: «на сайте видно,
 * а в приложении пусто» — это чаще всего разные источники данных.
 */
async function handleStats(env) {
  const rows = await env.DB.prepare(
    "SELECT collection, COUNT(*) AS n, MAX(updated_at) AS last FROM records WHERE deleted_at IS NULL GROUP BY collection ORDER BY collection"
  ).all();
  const out = {};
  for (const row of (rows.results || [])) {
    out[row.collection] = { count: Number(row.n) || 0, last: Number(row.last) || 0 };
  }
  let deleted = 0;
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM records WHERE deleted_at IS NOT NULL").first();
    deleted = row ? Number(row.n) : 0;
  } catch (e) { /* ignore */ }
  return json({ ok: true, time: nowMs(), collections: out, deleted: deleted });
}

/**
 * Выручка по точкам за промежуток — для сверки «устройство против сервера»
 * в разделе «Проверка».
 *
 * Считается по самим чекам (gross), без правок и отмен, ровно так же, как это
 * делает приложение на устройстве. Поэтому числа сравнимы, а любая разница
 * означает только одно: часть чеков ещё не доехала в одну из сторон.
 *
 * Продавец видит только свои точки, администратор и разработчик — все.
 * Период ограничен 8 днями: это защита от тяжёлого запроса на бесплатном тарифе.
 */
async function handleRevenue(env, actor, url) {
  const from = Number(url.searchParams.get('from'));
  const to = Number(url.searchParams.get('to'));
  if (!from || !to || !(to > from)) {
    return json({ error: 'Нужны from и to в миллисекундах' }, 400);
  }
  if (to - from > 8 * 86400000) {
    return json({ error: 'Период больше 8 дней не считаем' }, 400);
  }
  const amount = "COALESCE(json_extract(data,'$.total'),0)";
  const created = "CAST(json_extract(data,'$.createdAt') AS INTEGER)";
  try {
    const rows = await env.DB.prepare(
      "SELECT json_extract(data,'$.pointId') AS pointId," +
      " COUNT(*) AS n," +
      " SUM(" + amount + ") AS total," +
      " SUM(CASE WHEN json_extract(data,'$.payment')='cash' THEN " + amount + " ELSE 0 END) AS cash," +
      " SUM(CASE WHEN json_extract(data,'$.payment')='qr' THEN " + amount + " ELSE 0 END) AS qr," +
      " SUM(CASE WHEN json_extract(data,'$.payment')='mixed' THEN " + amount + " ELSE 0 END) AS mixed," +
      " MAX(updated_at) AS last," +
      " MAX(" + created + ") AS newest" +
      " FROM records WHERE collection='sales' AND deleted_at IS NULL" +
      " AND " + created + " >= ? AND " + created + " < ?" +
      " GROUP BY pointId"
    ).bind(from, to).all();

    const allowed = (actor && (actor.role === 'admin' || actor.role === 'dev')) ? null : userPointIdList(actor);
    const points = {};
    const round = function (value) { return Math.round((Number(value) || 0) * 100) / 100; };
    for (const row of (rows.results || [])) {
      const pointId = row.pointId || '';
      if (allowed && allowed.indexOf(pointId) === -1) continue;
      const key = pointId || 'none';
      points[key] = {
        pointId: pointId || null,
        count: Number(row.n) || 0,
        total: round(row.total),
        cash: round(row.cash),
        qr: round(row.qr),
        mixed: round(row.mixed),
        last: Number(row.last) || 0,
        newest: Number(row.newest) || 0
      };
    }
    return json({ ok: true, from: from, to: to, points: points, serverTime: nowMs() });
  } catch (err) {
    if (isQuotaError(err)) {
      return json({
        ok: false,
        code: 'db-quota',
        error: 'Дневной лимит базы исчерпан — сверка получится после 05:00 по Актобе (сброс лимита)',
        resetAt: nextQuotaResetAt()
      }, 503);
    }
    return json({ ok: false, error: 'Не удалось посчитать выручку: ' + String((err && err.message) || err) }, 500);
  }
}

async function countUsers(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM records WHERE collection='users' AND deleted_at IS NULL"
  ).first();
  return row ? Number(row.n) : 0;
}

async function countAdmins(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM records WHERE collection='users' AND deleted_at IS NULL AND json_extract(data,'$.role')='admin'"
  ).first();
  return row ? Number(row.n) : 0;
}

async function audit(env, actor, action, collection, entityId, ip) {
  try {
    await env.DB.prepare(
      'INSERT INTO audit_log (id, user_id, user_name, action, collection, entity_id, ip, created_at) VALUES (?,?,?,?,?,?,?,?)'
    ).bind(uid('audit'), actor ? actor.id : null, actor ? actor.fullName : null, action,
      collection || null, entityId || null, ip || null, nowMs()).run();
  } catch (e) { /* журнал не должен ломать основной запрос */ }
}

/* ============================ авторизация запроса ============================ */

async function authenticate(request, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.indexOf('Bearer ') === 0 ? header.slice(7).trim() : '';
  if (!env.JWT_SECRET) return { error: 'На сервере не задан JWT_SECRET', status: 500 };
  const payload = await verifyToken(token, env.JWT_SECRET);
  if (!payload) return { error: 'Требуется авторизация (токен недействителен)', status: 401 };
  const user = await getUserRecord(env, payload.sub);
  if (!user) return { error: 'Пользователь не найден или удалён', status: 401 };
  return { user: user, token: token };
}

/* ============================ регистрация и вход ============================ */

/** Копия записи сотрудника без хеша пароля — её можно отдавать на устройство. */
function stripUserSecrets(user) {
  const copy = Object.assign({}, user);
  delete copy.pass;
  return copy;
}

function publicUser(user) {
  const copy = Object.assign({}, user);
  delete copy.pass;
  return copy;
}

async function handleRegister(request, env) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);

  const fullName = String(body.fullName || '').trim();
  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  if (!fullName) return json({ error: 'Укажите полное имя' }, 400);
  if (!/^[A-Za-zА-Яа-яЁё0-9_.\-]{2,32}$/.test(username)) return json({ error: 'Имя пользователя: 2–32 символа (буквы, цифры, _ - .)' }, 400);
  if (password.length < 5) return json({ error: 'Пароль должен содержать минимум 5 символов' }, 400);

  const existing = await findUserByUsername(env, username);
  if (existing) return json({ error: 'Это имя пользователя уже занято' }, 409);

  const total = await countUsers(env);
  const role = total === 0 ? 'admin' : (total === 1 ? 'dev' : 'seller');

  const user = {
    id: uid('user'),
    fullName: fullName,
    username: username,
    pass: await hashPassword(password, env),
    role: role,
    pointId: null,
    workStart: '',
    workEnd: '',
    createdAt: nowMs(),
    updatedAt: nowMs()
  };

  await env.DB.prepare(
    'INSERT INTO records (collection, id, data, updated_at, deleted_at) VALUES (?,?,?,?,NULL)'
  ).bind('users', user.id, JSON.stringify(user), user.updatedAt).run();

  await audit(env, user, 'user.register', 'users', user.id, request.headers.get('CF-Connecting-IP'));

  const token = await signToken({
    sub: user.id,
    role: user.role,
    exp: Math.floor(nowMs() / 1000) + TOKEN_TTL_SECONDS
  }, env.JWT_SECRET);

  return json({ token: token, user: publicUser(user), role: role, firstUser: total === 0 });
}

async function handleLogin(request, env) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);

  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return json({ error: 'Введите имя пользователя и пароль' }, 400);

  const user = await findUserByUsername(env, username);
  if (!user) return json({ error: 'Неверное имя пользователя или пароль' }, 401);

  // защита от подбора: 8 неудачных попыток за 15 минут
  const windowStart = nowMs() - 15 * 60 * 1000;
  try {
    const fails = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action='user.login.failed' AND entity_id=? AND created_at > ?"
    ).bind(user.id, windowStart).first();
    if (fails && fails.n >= 8) {
      return json({ error: 'Слишком много неудачных попыток. Попробуйте через 15 минут' }, 429);
    }
  } catch (e) { /* журнал может быть недоступен — не блокируем вход */ }

  const ok = await verifyPassword(password, user.pass, env);
  if (!ok) {
    await audit(env, user, 'user.login.failed', 'users', user.id, request.headers.get('CF-Connecting-IP'));
    return json({ error: 'Неверное имя пользователя или пароль' }, 401);
  }

  const token = await signToken({
    sub: user.id,
    role: user.role,
    exp: Math.floor(nowMs() / 1000) + TOKEN_TTL_SECONDS
  }, env.JWT_SECRET);

  await audit(env, user, 'user.login', 'users', user.id, request.headers.get('CF-Connecting-IP'));

  return json({ token: token, user: publicUser(user) });
}

async function handleChangePassword(request, env, actor) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  if (next.length < 6) return json({ error: 'Новый пароль — минимум 6 символов' }, 400);

  const ok = await verifyPassword(current, actor.pass, env);
  if (!ok) return json({ error: 'Текущий пароль указан неверно' }, 403);

  const updated = Object.assign({}, actor, { pass: await hashPassword(next, env), updatedAt: nowMs() });
  await env.DB.prepare(
    "UPDATE records SET data=?, updated_at=? WHERE collection='users' AND id=?"
  ).bind(JSON.stringify(updated), updated.updatedAt, actor.id).run();

  await audit(env, actor, 'user.password', 'users', actor.id, request.headers.get('CF-Connecting-IP'));
  return json({ ok: true });
}

/** Сброс пароля сотрудника администратором */
async function handleResetPassword(request, env, actor) {
  if (actor.role !== 'admin') return json({ error: 'Недостаточно прав' }, 403);
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);
  const userId = String(body.userId || '');
  const next = String(body.newPassword || '');
  if (next.length < 6) return json({ error: 'Пароль — минимум 6 символов' }, 400);

  const target = await getUserRecord(env, userId);
  if (!target) return json({ error: 'Пользователь не найден' }, 404);

  const updated = Object.assign({}, target, { pass: await hashPassword(next, env), updatedAt: nowMs() });
  await env.DB.prepare(
    "UPDATE records SET data=?, updated_at=? WHERE collection='users' AND id=?"
  ).bind(JSON.stringify(updated), updated.updatedAt, userId).run();

  await audit(env, actor, 'user.password.reset', 'users', userId, request.headers.get('CF-Connecting-IP'));
  return json({ ok: true });
}


/* ============================ управление пользователями ============================ */

const USER_ROLES = ['admin', 'dev', 'seller'];

function userPointIdList(user) {
  const list = Array.isArray(user && user.pointIds) ? user.pointIds.filter(Boolean) : [];
  if (!list.length && user && user.pointId) list.push(user.pointId);
  return list;
}

function cleanUserPayload(body) {
  const pointIds = Array.isArray(body.pointIds)
    ? body.pointIds.filter(Boolean).slice(0, 50)
    : (body.pointId ? [body.pointId] : []);
  return {
    fullName: String(body.fullName || '').trim(),
    username: String(body.username || '').trim(),
    role: String(body.role || 'seller'),
    pointIds: pointIds,
    pointId: pointIds[0] || null,
    workStart: String(body.workStart || ''),
    workEnd: String(body.workEnd || '')
  };
}

async function handleCreateUser(request, env, actor) {
  if (actor.role !== 'admin') return json({ error: 'Только администратор может создавать пользователей' }, 403);
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);

  const data = cleanUserPayload(body);
  const password = String(body.password || '');

  if (!data.fullName) return json({ error: 'Укажите полное имя' }, 400);
  if (!/^[A-Za-zА-Яа-яЁё0-9_.\-]{2,32}$/.test(data.username)) return json({ error: 'Имя пользователя: 2–32 символа (буквы, цифры, _ - .)' }, 400);
  if (password.length < 5) return json({ error: 'Пароль — минимум 5 символов' }, 400);
  if (USER_ROLES.indexOf(data.role) === -1) return json({ error: 'Неизвестная роль' }, 400);

  if (await findUserByUsername(env, data.username)) return json({ error: 'Это имя пользователя уже занято' }, 409);

  const user = {
    id: uid('user'),
    fullName: data.fullName,
    username: data.username,
    pass: await hashPassword(password, env),
    role: data.role,
    pointIds: data.pointIds,
    pointId: data.pointId,
    workStart: data.workStart,
    workEnd: data.workEnd,
    createdAt: nowMs(),
    updatedAt: nowMs()
  };

  // Два администратора могут одновременно пройти проверку логина.
  // Повторяем проверку в том же SQL statement, где создаём запись.
  const created = await env.DB.prepare(
    "INSERT INTO records (collection,id,data,updated_at,deleted_at) " +
    "SELECT ?,?,?,?,NULL WHERE NOT EXISTS (SELECT 1 FROM records " +
    "WHERE collection='users' AND deleted_at IS NULL AND lower(json_extract(data,'$.username'))=lower(?))"
  ).bind('users', user.id, JSON.stringify(user), user.updatedAt, data.username).run();
  if (created && created.meta && Number(created.meta.changes) === 0) {
    return json({ error: 'Это имя пользователя уже занято' }, 409);
  }

  await audit(env, actor, 'user.create', 'users', user.id, request.headers.get('CF-Connecting-IP'));
  return json({ ok: true, user: publicUser(user) });
}

async function handleUpdateUser(request, env, actor) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);
  const userId = String(body.userId || '');
  if (!userId) return json({ error: 'Не указан пользователь' }, 400);

  const target = await getUserRecord(env, userId);
  if (!target) return json({ error: 'Пользователь не найден' }, 404);

  const isSelf = actor.id === userId;
  if (!isSelf && actor.role !== 'admin') return json({ error: 'Недостаточно прав' }, 403);
  if (target.role === 'admin' && actor.role !== 'admin') return json({ error: 'Недостаточно прав' }, 403);

  const data = cleanUserPayload(body);
  if (!data.fullName) return json({ error: 'Укажите полное имя' }, 400);
  if (!/^[A-Za-zА-Яа-яЁё0-9_.\-]{2,32}$/.test(data.username)) return json({ error: 'Имя пользователя: 2–32 символа (буквы, цифры, _ - .)' }, 400);

  // сменить роль может только администратор, себе — нельзя понизить последнего админа
  if (data.role !== target.role) {
    if (actor.role !== 'admin') return json({ error: 'Роль меняет администратор' }, 403);
    if (target.role === 'admin' && data.role !== 'admin' && (await countAdmins(env)) <= 1) {
      return json({ error: 'Нельзя понизить роль последнего администратора' }, 400);
    }
  }
  if (USER_ROLES.indexOf(data.role) === -1) return json({ error: 'Неизвестная роль' }, 400);

  const dup = await findUserByUsername(env, data.username);
  if (dup && dup.id !== userId) return json({ error: 'Это имя пользователя уже занято' }, 409);

  const patch = {
    fullName: data.fullName,
    username: data.username,
    role: data.role,
    pointIds: data.pointIds,
    pointId: data.pointId,
    workStart: data.workStart,
    workEnd: data.workEnd,
    updatedAt: nowMs()
  };

  const password = String(body.password || '');
  if (password) {
    if (password.length < 5) return json({ error: 'Пароль — минимум 5 символов' }, 400);
    patch.pass = await hashPassword(password, env);
  }

  const updated = Object.assign({}, target, patch);
  await env.DB.prepare(
    "UPDATE records SET data=?, updated_at=? WHERE collection='users' AND id=?"
  ).bind(JSON.stringify(updated), updated.updatedAt, userId).run();

  await audit(env, actor, 'user.update', 'users', userId, request.headers.get('CF-Connecting-IP'));
  return json({ ok: true, user: publicUser(updated) });
}

/* ============================ синхронизация ============================ */

function sanitizeRecord(record) {
  if (!record || typeof record !== 'object' || !record.id) return null;
  const copy = Object.assign({}, record);
  if (typeof copy.updatedAt !== 'number' || !isFinite(copy.updatedAt)) {
    copy.updatedAt = nowMs();
  }
  if (copy.updatedAt > nowMs() + 24 * 60 * 60 * 1000) copy.updatedAt = nowMs();
  return copy;
}

/* ============================ склад: слияние вместо перезаписи ============================

   Строка склада — это ЖУРНАЛ движений: остаток = baseQty + сумма history[].delta.
   Раньше push писал запись целиком («кто последний, тот и прав»). Из-за этого
   правка остатка, сделанная владельцем, исчезала с сервера после первой же
   продажи с другого устройства: у того устройства в записи правки нет, а
   updatedAt новее — оно затирало всю строку. Владелец видел свои цифры (они
   остались у него на устройстве), продавец — старые. Теперь сервер сам
   объединяет журналы: движения складываются, ничего не теряется.

   Логика — точная копия mergeStockRows() из app/src/core.js (тест
   test/stock-sync-level.js сверяет оба варианта на одних данных). */

const STOCK_HISTORY_LIMIT = 2000;

function stockMoveKey(h) {
  if (!h) return '';
  if (h.saleId) return 'sale:' + h.saleId + ':' + (h.productId || '') + ':' + (Number(h.delta) || 0);
  if (h.supplyId) return 'supply:' + h.supplyId + ':' + (Number(h.delta) || 0);
  if (h.repairDay) return 'repair:' + (h.productId || '') + ':' + h.repairDay + ':' + (h.kind || '');
  return 'm:' + (Number(h.at) || 0) + ':' + (Number(h.delta) || 0) + ':' + (h.kind || '') + ':' + (h.note || '');
}

/** Обрезка журнала: старые движения сворачиваются в baseQty (как на клиенте). */
function trimStockRow(row) {
  if (!row || !Array.isArray(row.history) || row.history.length <= STOCK_HISTORY_LIMIT) return row;
  const dropped = row.history.slice(STOCK_HISTORY_LIMIT);
  let sum = 0;
  let lastAt = Number(row.baseAt) || 0;
  for (const h of dropped) {
    sum += Number(h.delta) || 0;
    const at = Number(h.at) || 0;
    if (at > lastAt) lastAt = at;
  }
  row.baseQty = (Number(row.baseQty) || 0) + sum;
  row.baseAt = lastAt;
  row.history = row.history.slice(0, STOCK_HISTORY_LIMIT);
  return row;
}

/** Слияние двух копий одной строки склада: журналы складываются без дублей. */
function stockBaseQty(row) {
  if (!row) return 0;
  if (row.baseQty !== undefined && row.baseQty !== null && isFinite(Number(row.baseQty))) return Number(row.baseQty);
  const sum = (Array.isArray(row.history) ? row.history : []).reduce(function (n,h) { return n + (Number(h && h.delta) || 0); }, 0);
  return (Number(row.qty) || 0) - sum;
}

function mergeStockRecord(local, incoming) {
  const l = local || {};
  const inc = incoming || {};
  const localBaseAt = Number(l.baseAt) || 0;
  const incomingBaseAt = Number(inc.baseAt) || 0;
  let base, baseAt;
  if (localBaseAt >= incomingBaseAt) {
    base = stockBaseQty(l);
    baseAt = localBaseAt;
  } else {
    base = stockBaseQty(inc);
    baseAt = incomingBaseAt;
  }
  const seen = {};
  const out = [];
  const add = function (h) {
    if (!h || !h.delta) return;
    if ((Number(h.at) || 0) <= baseAt) return; // уже учтено в baseQty
    const k = stockMoveKey(h);
    if (seen[k]) return;
    seen[k] = 1;
    out.push(h);
  };
  (Array.isArray(inc.history) ? inc.history : []).forEach(add);
  (Array.isArray(l.history) ? l.history : []).forEach(add);
  out.sort(function (a, b) {
    var time = (Number(b.at) || 0) - (Number(a.at) || 0);
    if (time) return time;
    // Один и тот же порядок на всех устройствах даже при равном времени.
    var ka = stockMoveKey(a), kb = stockMoveKey(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });

  let sum = 0;
  out.forEach(function (h) { sum += Number(h.delta) || 0; });

  const row = Object.assign({}, l, inc);
  row.baseQty = base;
  if (baseAt) row.baseAt = baseAt;
  row.qty = base + sum;
  let balance = row.qty;
  row.history = out.map(function (h) {
    const entry = Object.assign({}, h, { qtyAfter: balance });
    balance -= Number(h.delta) || 0;
    return entry;
  });
  row.updatedAt = Math.max(Number(l.updatedAt) || 0, Number(inc.updatedAt) || 0);
  return trimStockRow(row);
}

/** Отпечаток содержимого строки: по нему видно, изменилось ли что-то после слияния. */
function stockFingerprint(row) {
  const h = (row && Array.isArray(row.history)) ? row.history : [];
  return [Number(row && row.baseQty) || 0, Number(row && row.baseAt) || 0,
    Number(row && row.qty) || 0, h.map(function (entry) { return stockMoveKey(entry) + ":" + String(entry && entry.qtyAfter); }).sort().join(',')].join('|');
}

/**
 * Товар из базы (для слияния назначений при синхронизации).
 */
async function getProductRecord(env, id) {
  const row = await env.DB.prepare(
    "SELECT data, updated_at FROM records WHERE collection='products' AND id=? AND deleted_at IS NULL"
  ).bind(id).first();
  if (!row) return null;
  try {
    const record = JSON.parse(row.data);
    record.updatedAt = Math.max(Number(record.updatedAt) || 0, Number(row.updated_at) || 0);
    return record;
  } catch (e) {
    return null;
  }
}

/**
 * Слияние товара при синхронизации: назначения на точки и категория.
 *
 * Устройство, которому ещё не приехали точки или категории (новый телефон,
 * первый запуск, слабая сеть), присылает «бедную» запись — `categoryId: ''`,
 * `pointIds: []`. Раньше она затирала привязки у всех, и товар пропадал из
 * кассы, хотя продавался. Теперь пустая категория не перетирает непустую,
 * а пустые точки применяются только если владелец снял их вручную —
 * об этом говорит отметка `pointsClearedAt` (её ставит карточка товара).
 *
 * Возвращает { record, restored }: restored = true, если пришлось вернуть
 * поля из сохранённой версии (тогда запись пишется с новой отметкой времени).
 */
function mergeProductLinks(stored, incoming) {
  if (!incoming) return { record: incoming, restored: false };
  const out = Object.assign({}, incoming);
  let restored = false;
  if (!stored) return { record: out, restored: false };

  if (!out.categoryId && stored.categoryId) {
    out.categoryId = stored.categoryId;
    restored = true;
  }

  const storedIds = Array.isArray(stored.pointIds) ? stored.pointIds : [];
  const incomingIds = Array.isArray(incoming.pointIds) ? incoming.pointIds : [];
  if (incomingIds.length) {
    // список пришёл полный — это осознанный выбор точек, снимаем старую пометку
    delete out.pointsClearedAt;
  } else if (storedIds.length) {
    const clearedAt = Number(incoming.pointsClearedAt) || 0;
    const storedAt = Number(stored.updatedAt) || 0;
    const clearedOnPurpose = clearedAt && clearedAt >= storedAt;
    if (!clearedOnPurpose) {
      out.pointIds = storedIds.slice();
      if (stored.pointsClearedAt !== undefined) out.pointsClearedAt = stored.pointsClearedAt;
      restored = true;
    }
  }
  return { record: out, restored: restored };
}

/**
 * Склад: атомарное условное обновление. Два запроса могут прочитать один
 * снимок до записи; тогда только один имеет право заменить этот снимок.
 * Второй перечитывает уже записанный журнал и повторяет слияние. Сравниваем
 * и JSON, и отметку времени: запросы могут попасть в одну миллисекунду.
 * Удалённая строка не оживает от старого снимка продавца.
 */
async function writeStockRecord(env, incoming, allowAlias) {
  const sourceId = incoming.id;
  const pairKnown = allowAlias && incoming.pointId && incoming.productId;
  for (let attempt = 0; attempt < 8; attempt++) {
    let target = incoming;
    let stored = await env.DB.prepare(
      "SELECT data, updated_at, deleted_at FROM records WHERE collection='stock' AND id=?"
    ).bind(sourceId).first();
    if (stored && stored.deleted_at != null) return { rejected: true };
    // Сотрудник с устаревшей локальной базой мог впервые продать товар,
    // уже заведённый на складе другим устройством. Не создаём вторую строку.
    // Старый клиент не понимает замену id; протокол включается только новым.
    if (!stored && pairKnown) {
      const existing = await env.DB.prepare(
        "SELECT id,data,updated_at,deleted_at FROM records WHERE collection='stock' AND deleted_at IS NULL " +
        "AND json_extract(data,'$.pointId')=? AND json_extract(data,'$.productId')=? ORDER BY id LIMIT 1"
      ).bind(incoming.pointId, incoming.productId).first();
      if (existing) {
        const original = JSON.parse(existing.data);
        // Новый ряд со списанием начинается с нулевой базы; несовместимое
        // начальное количество нельзя молча прибавить или проигнорировать.
        if ((Number(incoming.baseAt)||0) > (Number(original.baseAt)||0) ||
            (stockBaseQty(incoming)!==0 && stockBaseQty(incoming)!==stockBaseQty(original))) {
          return { conflict: true };
        }
        target = Object.assign({}, incoming, {id:existing.id});
        stored = existing;
      }
    }
    const previous = stored ? JSON.parse(stored.data) : null;
    const merged = previous ? mergeStockRecord(previous, target) : target;
    const aliased = sourceId !== target.id;
    if (previous && stockFingerprint(merged) === stockFingerprint(previous)) {
      return { changed: false, stamp: Number(stored.updated_at) || 0,
        alias: aliased ? target.id : null, record: aliased ? previous : null };
    }
    const stamp = Math.max(nowMs(), (Number(stored && stored.updated_at) || 0) + 1);
    const record = Object.assign({}, merged, { updatedAt: Math.max(Number(merged.updatedAt) || 0, stamp) });
    let statement;
    if (stored) {
      statement = env.DB.prepare(
        "UPDATE records SET data=?, updated_at=? WHERE collection='stock' AND id=? AND data=? AND updated_at=? AND deleted_at IS NULL"
      ).bind(JSON.stringify(record), stamp, target.id, stored.data, stored.updated_at);
    } else if (pairKnown) {
      // Один атомарный SQL: даже два разных id для ещё не учтённой пары
      // не могут появиться одновременно. Проигравший повторит поиск.
      statement = env.DB.prepare(
        "INSERT INTO records (collection,id,data,updated_at,deleted_at) " +
        "SELECT ?,?,?,?,NULL WHERE NOT EXISTS (SELECT 1 FROM records WHERE collection='stock' AND deleted_at IS NULL " +
        "AND json_extract(data,'$.pointId')=? AND json_extract(data,'$.productId')=?) " +
        "ON CONFLICT(collection,id) DO NOTHING"
      ).bind('stock', target.id, JSON.stringify(record), stamp, target.pointId, target.productId);
    } else {
      statement = env.DB.prepare(
        "INSERT INTO records (collection, id, data, updated_at, deleted_at) VALUES (?,?,?,?,NULL) ON CONFLICT(collection,id) DO NOTHING"
      ).bind('stock', target.id, JSON.stringify(record), stamp);
    }
    const result = await statement.run();
    if (result && result.meta && Number(result.meta.changes) === 1) {
      return { changed: true, stamp: stamp, alias: aliased ? target.id : null, record: aliased ? record : null };
    }
  }
  return { retry: true };
}

/**
 * Товары, по которым у продавца есть остаток на его точках.
 * Нужны, чтобы товар с потерянной привязкой всё равно доехал до его устройства.
 */
async function sellerStockScope(env, actor) {
  const allowed = userPointIdList(actor);
  const productIdsAtSellerPoints = {};
  if (!allowed.length) return { productIdsAtSellerPoints };
  try {
    // Не отсекаем первые 2000 строк по всей сети: нужный товар может быть
    // за границей. Выбираем только строки разрешённых точек, без чужих остатков.
    for (let offset = 0; offset < allowed.length; offset += 50) {
      const part = allowed.slice(offset, offset + 50);
      const rows = await env.DB.prepare(
        "SELECT DISTINCT CASE WHEN json_valid(data) THEN json_extract(data,'$.productId') END AS product_id FROM records " +
        "WHERE collection='stock' AND deleted_at IS NULL AND " +
        "CASE WHEN json_valid(data) THEN json_extract(data,'$.pointId') END IN (" + part.map(() => '?').join(',') + ")"
      ).bind(...part).all();
      for (const row of (rows.results || [])) {
        if (row.product_id) productIdsAtSellerPoints[row.product_id] = true;
      }
    }
  } catch (e) { /* нет доступа — работаем как раньше */ }
  return { productIdsAtSellerPoints };
}

/**
 * Что продавцу разрешено получать с сервера: только его точки, товары этих точек,
 * их склад и его собственные операции. Остальное не уходит на устройство вовсе.
 */
/**
 * Индексы по времени. Без них каждый запрос синхронизации читает ВСЮ таблицу
 * (D1 считает строки по сканированию), и бесплатный лимит 5 млн строк в день
 * выгорает за несколько часов работы 20 устройств.
 */
let indexesReady = false;
let versionsFilled = false;
async function ensureIndexes(env) {
  if (indexesReady || !env || !env.DB) return false;
  try {
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_records_updated ON records(updated_at)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_records_sync_order ON records(updated_at,collection,id)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_records_deleted ON records(deleted_at)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_records_collection ON records(collection, updated_at)').run();
    // Таблица версий: одна строка на коллекцию. Благодаря ей проверка
    // «есть ли новое» читает 12 строк вместо всей базы.
    await env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS versions (collection TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0, d INTEGER NOT NULL DEFAULT 0)'
    ).run();
    indexesReady = true;
    await ensureVersionsFilled(env).catch(function () { /* не критично */ });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Разовая заливка таблицы версий из самих записей.
 * Делается один раз: пока таблица пустая. Стоит одного полного чтения
 * и после этого больше никогда не повторяется.
 */
async function ensureVersionsFilled(env) {
  if (!env || !env.DB) return false;
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM versions').first();
  if (count && Number(count.n) > 0) return true;
  const rows = await env.DB.prepare(
    'SELECT collection, MAX(updated_at) AS v, MAX(deleted_at) AS d FROM records GROUP BY collection'
  ).all();
  const list = (rows && rows.results) || [];
  if (!list.length) return true;
  const stmts = list.map(function (row) {
    return env.DB.prepare(
      'INSERT INTO versions (collection, v, d) VALUES (?,?,?) ' +
      'ON CONFLICT(collection) DO UPDATE SET v=MAX(versions.v, excluded.v), d=MAX(versions.d, excluded.d)'
    ).bind(String(row.collection), Number(row.v) || 0, Number(row.d) || 0);
  });
  await env.DB.batch(stmts);
  versionsFilled = true;
  return true;
}

/**
 * Двигает версии после записи. Значения только растут (MAX), поэтому
 * одновременные записи с разных устройств ничего не теряют.
 */
/** Копит максимальные отметки по коллекциям в пределах одного запроса. */
function touchVersion(acc, collection, v, d) {
  if (!acc || !collection) return acc;
  const cur = acc[collection] || { v: 0, d: 0 };
  acc[collection] = {
    v: Math.max(cur.v || 0, Number(v) || 0),
    d: Math.max(cur.d || 0, Number(d) || 0)
  };
  return acc;
}

async function bumpVersions(env, touched) {
  if (!env || !env.DB || !touched) return false;
  const names = Object.keys(touched);
  if (!names.length) return false;
  try {
    const stmts = names.map(function (name) {
      const item = touched[name] || {};
      return env.DB.prepare(
        'INSERT INTO versions (collection, v, d) VALUES (?,?,?) ' +
        'ON CONFLICT(collection) DO UPDATE SET v=MAX(versions.v, excluded.v), d=MAX(versions.d, excluded.d)'
      ).bind(String(name), Number(item.v) || 0, Number(item.d) || 0);
    });
    await env.DB.batch(stmts);
    return true;
  } catch (e) {
    return false;
  }
}

/** Ошибка лимита D1: бесплатный тариф кончился на сегодня. */
function isQuotaError(err) {
  const text = String((err && (err.message || err)) || '');
  return /exceeded D1|daily row|free tier|rate limit|too many requests/i.test(text);
}

/**
 * Когда сбросится дневной лимит D1: следующая полночь UTC (= 05:00 по Актобе).
 * Раньше здесь вычитали 5 часов и получали 19:00 UTC — то есть момент,
 * который уже прошёл, и приложение начинало долбить сервер впустую.
 */
function nextQuotaResetAt() {
  const DAY = 86400000;
  let next = Math.ceil(nowMs() / DAY) * DAY;
  if (next <= nowMs()) next += DAY;
  return next;
}

function scopeRecordsForActor(actor, collection, list, extra) {
  if (!actor || actor.role === 'admin' || actor.role === 'dev') return list;
  const allowed = userPointIdList(actor);
  const inScope = function (pointId) {
    if (!pointId) return false;
    return allowed.indexOf(pointId) !== -1;
  };
  if (collection === 'users') {
    // Сотруднику отдаём только его собственную запись — без хеша пароля.
    // Раньше не-администратору не приходило ничего, и назначенные точки
    // доезжали до устройства лишь при повторном входе: продавец неделями
    // не видел новую точку (а после строгого фильтра в 3.6.47 — вообще ничего).
    return list.filter(function (row) { return row && row.id === actor.id; })
      .map(stripUserSecrets);
  }
  if (collection === 'categories' || collection === 'settings') return list;
  if (collection === 'points') return list.filter(function (row) { return allowed.indexOf(row.id) !== -1; });
  if (collection === 'products') {
    const stockProducts = (extra && extra.productIdsAtSellerPoints) || null;
    return list.filter(function (row) {
      const ids = Array.isArray(row.pointIds) ? row.pointIds : [];
      if (!ids.length) return true;
      if (ids.some(function (id) { return allowed.indexOf(id) !== -1; })) return true;
      // По товару есть остаток на точке продавца — значит он там продаётся,
      // даже если привязка к точке потерялась. Иначе товар молча исчезал бы.
      return !!(stockProducts && stockProducts[row.id]);
    });
  }
  if (collection === 'time') return list.filter(function (row) { return row.userId === actor.id; });
  if (collection === 'sales' || collection === 'expenses' || collection === 'stock' || collection === 'supplies' || collection === 'saleChanges' || collection === 'stockChecks') {
    return list.filter(function (row) { return inScope(row.pointId); });
  }
  return [];
}

function canWrite(actor, collection, record) {
  if (actor.role === 'admin') return true;
  if (actor.role === 'dev') {
    if (DEV_FORBIDDEN_COLLECTIONS.indexOf(collection) !== -1) return false;
    if (collection === 'users' && record && record.role === 'admin') return false;
    return true;
  }
  // продавец
  if (SELLER_COLLECTIONS.indexOf(collection) === -1) return false;
  const allowed = userPointIdList(actor);
  if (collection === 'sales' && record && record.userId && record.userId !== actor.id) return false;
  if (collection === 'expenses' && record && record.userId && record.userId !== actor.id) return false;
  if ((collection === 'sales' || collection === 'expenses' || collection === 'stock' || collection === 'saleChanges' || collection === 'stockChecks') &&
      record && record.pointId && allowed.length && allowed.indexOf(record.pointId) === -1) return false;
  if (collection === 'saleChanges' && record && record.userId && record.userId !== actor.id) return false;
  if (collection === 'stockChecks' && record && record.userId && record.userId !== actor.id) return false;
  if (collection === 'time' && record && record.userId !== actor.id) return false;
  return true;
}

/**
 * Дешёвая проверка «есть ли что-то новое».
 *
 * Читает только максимумы времени из индексов — это 2 строки вместо сотен,
 * которые тянет обычная синхронизация. Устройство сначала спрашивает пинг,
 * и если версия не изменилась, вообще не читает таблицу.
 */
async function dataVersion(env) {
  // 12 строк из таблицы версий вместо полного скана записей.
  // Если таблицы ещё нет (первый запуск) — честно падаем на старый способ.
  try {
    const row = await env.DB.prepare('SELECT MAX(v) AS v, MAX(d) AS d FROM versions').first();
    if (row) return { v: Number(row.v) || 0, d: Number(row.d) || 0 };
  } catch (e) { /* таблицы версий ещё нет */ }
  const legacy = await env.DB.prepare('SELECT MAX(updated_at) AS v, MAX(deleted_at) AS d FROM records').first();
  return { v: Number(legacy && legacy.v) || 0, d: Number(legacy && legacy.d) || 0 };
}

/**
 * Новый курсор после выборки.
 *
 * Частичная выборка (только справочники) курсор НЕ двигает: иначе продажи,
 * которые ещё не приехали на устройство, оказались бы «позади» курсора и
 * потерялись бы навсегда. Это главная ловушка частичной синхронизации.
 */
function cursorAfterPull(options) {
  const since = Number(options && options.since) || 0;
  if (options && options.partial) return since;
  const maxUpdated = Number(options && options.maxUpdated) || 0;
  return Math.max(0, Math.max(maxUpdated, since) - 500);
}

let devicesReady = false;

/** Список устройств: кто, с какой версией и когда последний раз выходил на связь. */
async function ensureDevicesTable(env) {
  if (devicesReady || !env || !env.DB) return false;
  try {
    await env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS devices (' +
      'id TEXT PRIMARY KEY, username TEXT, role TEXT, version TEXT, platform TEXT, ' +
      'first_seen INTEGER, last_seen INTEGER)'
    ).run();
    devicesReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Отметка устройства. Нужна, чтобы администратор видел, у кого из сотрудников
 * старая версия приложения: старые версии опрашивают сервер чаще и зря жгут лимит.
 */
async function noteDevice(env, actor, deviceId, version, platform) {
  const id = String(deviceId || '').slice(0, 64);
  if (!id || !env || !env.DB) return false;
  try {
    await ensureDevicesTable(env);
    const now = nowMs();
    await env.DB.prepare(
      'INSERT INTO devices (id, username, role, version, platform, first_seen, last_seen) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET username = excluded.username, role = excluded.role, ' +
      'version = excluded.version, platform = excluded.platform, last_seen = excluded.last_seen'
    ).bind(id, actor.username || '', actor.role || '',
      String(version || '').slice(0, 24), String(platform || '').slice(0, 40), now, now).run();
    return true;
  } catch (e) {
    return false;
  }
}

/** Хеш содержимого: одинаковые снимки не занимают место дважды. */
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(function (b) {
    return b.toString(16).padStart(2, '0');
  }).join('');
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Разбирает «data:image/jpeg;base64,...» на тип и содержимое. */
function parseDataUrl(value) {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(String(value || ''));
  if (!match) return null;
  return { type: match[1], base64: match[2] };
}

const PHOTO_KEY_RE = /^p:[a-f0-9]{64}$/;

/**
 * Загрузка снимка. Хранится в KV: бесплатный тариф — 1 ГБ, 1000 записей в сутки,
 * то есть запись тратится только когда появляется новое фото.
 * Если хранилище недоступно, приложение пришлёт снимок внутри записи, как раньше.
 */
// Продажи меняют склад часто. Не расходуем KV-записи на каждую продажу:
// активный склад/касса смотрят дешёвый счётчик stock в таблице versions.
const CATALOG_SET = ['products', 'points', 'categories', 'users', 'settings', 'supplies'];

/**
 * Версия справочников (товары, точки, сотрудники, настройки) в KV.
 *
 * Правка справочника — событие редкое, поэтому версию обновляем только тогда,
 * когда что-то реально изменилось. Устройство проверяет её одним чтением KV:
 * строки D1 при этом не тратятся вообще, а изменения видны за секунды.
 */
async function bumpCatalogVersion(env) {
  if (!env || !env.PHOTOS) return null;
  try {
    const v = String(nowMs());
    await env.PHOTOS.put('meta:catalog', v);
    return v;
  } catch (e) {
    return null;
  }
}

/**
 * Правка сотрудника/пароля/регистрации: двигаем и версию в D1, и KV-версию
 * справочников — чтобы другие устройства увидели это за секунды, а не по расписанию.
 */
async function afterCatalogWrite(response, env) {
  try {
    if (response && response.status >= 200 && response.status < 300) {
      await bumpVersions(env, { users: { v: nowMs(), d: 0 } });
      await bumpCatalogVersion(env);
    }
  } catch (e) { /* версии не должны ломать сам ответ */ }
  return response;
}

async function readCatalogVersion(env) {
  if (!env || !env.PHOTOS) return null;
  try {
    return await env.PHOTOS.get('meta:catalog');
  } catch (e) {
    return null;
  }
}

async function handlePhotoUpload(request, env) {
  if (!env || !env.PHOTOS) {
    return json({ error: 'Хранилище фото не подключено', code: 'photos-off' }, 501);
  }
  const body = await request.json().catch(function () { return null; });
  const parsed = parseDataUrl(body && body.data);
  if (!parsed) return json({ error: 'Некорректное изображение' }, 400);
  if (parsed.base64.length > 12 * 1024 * 1024) {
    return json({ error: 'Снимок слишком большой' }, 413);
  }
  try {
    const bytes = base64ToBytes(parsed.base64);
    const key = 'p:' + (await sha256Hex(bytes));
    await env.PHOTOS.put(key, bytes, {
      metadata: { type: parsed.type, size: bytes.length }
    });
    const origin = new URL(request.url).origin;
    return json({ ok: true, key: key, size: bytes.length, url: origin + '/api/photos/' + key });
  } catch (e) {
    return json({ error: 'Не удалось сохранить снимок', code: 'photos-off', details: String((e && e.message) || e) }, 503);
  }
}

/** Выдача снимка. Адрес неугадываемый (хеш содержимого), кешируется навсегда. */
async function handlePhotoGet(env, key) {
  if (!env || !env.PHOTOS) return json({ error: 'Хранилище фото не подключено' }, 501);
  if (!PHOTO_KEY_RE.test(key)) return json({ error: 'Нет такого снимка' }, 400);
  const stored = await env.PHOTOS.getWithMetadata(key, { type: 'arrayBuffer' });
  if (!stored || !stored.value) return json({ error: 'Нет такого снимка' }, 404);
  const type = (stored.metadata && stored.metadata.type) || 'image/jpeg';
  return new Response(stored.value, {
    headers: {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

async function handleDevices(env, actor) {
  if (!actor || (actor.role !== 'admin' && actor.role !== 'dev')) {
    return json({ error: 'Недостаточно прав' }, 403);
  }
  try {
    await ensureDevicesTable(env);
    const rows = await env.DB.prepare(
      'SELECT id, username, role, version, platform, first_seen, last_seen ' +
      'FROM devices ORDER BY last_seen DESC LIMIT 60'
    ).all();
    const devices = (rows.results || []).map(function (r) {
      return {
        id: r.id,
        username: r.username || '',
        role: r.role || '',
        version: r.version || '',
        platform: r.platform || '',
        firstSeen: Number(r.first_seen) || 0,
        lastSeen: Number(r.last_seen) || 0
      };
    });
    return json({ ok: true, devices: devices, count: devices.length });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}

async function catalogVersions(env) {
  try {
    const rows = await env.DB.prepare('SELECT collection, v, d FROM versions').all();
    const out = {};
    for (const row of (rows.results || [])) {
      out[row.collection] = { v: Number(row.v) || 0, d: Number(row.d) || 0 };
    }
    return out;
  } catch (e) {
    return null;
  }
}

async function handlePing(env, actor, url) {
  await ensureIndexes(env);
  const version = await dataVersion(env);
  noteRows(12, 0);
  // отметка устройства — не чаще, чем присылает клиент; ошибки не мешают пину
  if (actor && url) {
    const deviceId = url.searchParams.get('d');
    if (deviceId) {
      await noteDevice(env, actor, deviceId, url.searchParams.get('v'), url.searchParams.get('p'));
    }
  }
  // версии по коллекциям: устройство видит, изменились ли справочники
  // (товары, цены, точки) отдельно от продаж — и тянет только нужное
  const catalogVersion = await readCatalogVersion(env);
  const byCollection = url && url.searchParams.get('collections') !== '0'
    ? await catalogVersions(env)
    : null;
  return json({ ok: true, v: version.v, d: version.d, catalog: catalogVersion, collections: byCollection, serverTime: nowMs() });
}

/* ============================ счётчик расхода ============================ */

/**
 * Приблизительный счётчик: сколько строк мы прочитали и записали за сутки (UTC).
 * Точные цифры всегда есть в панели Cloudflare; здесь — чтобы в «Проверке»
 * было видно «сегодня 2% лимита», а не сюрприз в 18:00.
 * В D1 пишется не чаще раза в минуту.
 */
let usageReads = 0;
let usageWrites = 0;
let usageFlushedAt = 0;
let usageDate = '';

function usageKey(ts) {
  const d = new Date(ts || nowMs());
  return 'usage:' + d.toISOString().slice(0, 10);
}

// Тариф Workers Paid считает лимиты D1 за месяц, поэтому такой же счётчик
// ведём помесячно: ключ «usage:m:ГГГГ-ММ».
function monthUsageKey(ts) {
  const d = new Date(ts || nowMs());
  return 'usage:m:' + d.toISOString().slice(0, 7);
}

const PLAN_MONTHLY_READS = 25000000000;   // Workers Paid: 25 млрд строк чтения в месяц
const PLAN_MONTHLY_WRITES = 50000000;     // 50 млн строк записи в месяц
const PLAN_DB_BYTES = 5000000000;         // 5 ГБ на базу
const FREE_DAILY_READS = 5000000;         // для сравнения: что было бы на Free
const FREE_DAILY_WRITES = 100000;

/** Начало следующего месяца по UTC — когда обнуляется месячный счётчик. */
function nextMonthResetAt(ts) {
  const d = new Date(ts || nowMs());
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function noteRows(rowsRead, rowsWritten) {
  usageReads += Math.max(0, Number(rowsRead) || 0);
  usageWrites += Math.max(0, Number(rowsWritten) || 0);
}

function flushUsage(env, ctx) {
  if (!env || !env.DB) return;
  if (usageReads + usageWrites === 0) return;
  const now = nowMs();
  if (now - usageFlushedAt < 60000) return;
  const reads = usageReads;
  const writes = usageWrites;
  usageReads = 0;
  usageWrites = 0;
  usageFlushedAt = now;
  const keys = [usageKey(now), monthUsageKey(now)];
  const inc =
    'UPDATE meta SET value = json_set(value, ' +
    "'$.r', COALESCE(json_extract(value, '$.r'), 0) + ?, " +
    "'$.w', COALESCE(json_extract(value, '$.w'), 0) + ?) WHERE key = ?";
  let job;
  try {
    const statements = [];
    keys.forEach(function (key) {
      statements.push(
        env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
          .bind(key, '{"r":0,"w":0}')
      );
    });
    keys.forEach(function (key) {
      statements.push(env.DB.prepare(inc).bind(reads, writes, key));
    });
    job = env.DB.batch(statements);
  } catch (e) {
    return;                                  // счётчик не должен мешать работе
  }
  // Счётчик пишется после ответа: без waitUntil воркер может не успеть
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job.catch(function () {}));
  else job.catch(function () {});
}

/** Помесячный расход: берём счётчик месяца, а если его нет — складываем дни. */
async function monthUsage(env, ts) {
  const key = monthUsageKey(ts);
  let stored = null;
  try {
    const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
    if (row && row.value) stored = JSON.parse(row.value);
  } catch (e) { /* таблицы meta может не быть на старой базе */ }
  if (stored && ((Number(stored.r) || 0) + (Number(stored.w) || 0)) > 0) {
    return { key: key, reads: Number(stored.r) || 0, writes: Number(stored.w) || 0, from: 'month' };
  }
  // Счётчик месяца появился только сейчас — восстанавливаем из дневных записей.
  const monthPart = key.replace('usage:m:', '');
  let reads = 0;
  let writes = 0;
  try {
    const rows = await env.DB
      .prepare("SELECT key, value FROM meta WHERE key LIKE 'usage:_%'")
      .all();
    (rows.results || []).forEach(function (row) {
      const name = String(row.key || '');
      if (!/^usage:\d{4}-\d{2}-\d{2}$/.test(name)) return;
      if (name.slice(6, 13) !== monthPart) return;
      let parsed = null;
      try { parsed = JSON.parse(row.value); } catch (e) { parsed = null; }
      if (!parsed) return;
      reads += Number(parsed.r) || 0;
      writes += Number(parsed.w) || 0;
    });
  } catch (e) { /* останется ноль — покажем хотя бы день */ }
  return { key: key, reads: reads, writes: writes, from: 'days' };
}

async function handleBudget(env) {
  const now = nowMs();
  let stored = { r: 0, w: 0 };
  try {
    const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(usageKey(now)).first();
    if (row && row.value) stored = JSON.parse(row.value) || stored;
  } catch (e) { /* таблицы meta может не быть на старой базе */ }
  const reads = (Number(stored.r) || 0) + usageReads;
  const writes = (Number(stored.w) || 0) + usageWrites;

  const month = await monthUsage(env, now);
  const monthReads = month.reads + usageReads;
  const monthWrites = month.writes + usageWrites;
  const dayStart = Math.floor(now / 86400000) * 86400000;

  return json({
    ok: true,
    // тариф, по которому считаются лимиты
    plan: 'paid',
    planName: 'Cloudflare Workers Paid',
    date: usageKey(now),
    reads: reads,
    writes: writes,
    month: {
      key: month.key,
      reads: monthReads,
      writes: monthWrites,
      from: month.from
    },
    limits: {
      monthlyReads: PLAN_MONTHLY_READS,
      monthlyWrites: PLAN_MONTHLY_WRITES,
      dbBytes: PLAN_DB_BYTES,
      // для сравнения: что было бы на бесплатном тарифе
      freeDailyReads: FREE_DAILY_READS,
      freeDailyWrites: FREE_DAILY_WRITES,
      paidMonthlyReads: PLAN_MONTHLY_READS,
      paidMonthlyWrites: PLAN_MONTHLY_WRITES
    },
    resetAt: nextMonthResetAt(now),
    resetAtDay: dayStart + 86400000,
    note: 'Приблизительный расход по данным воркера; точные цифры — в панели Cloudflare'
  });
}

async function handleSync(request, env, actor) {
  await ensureIndexes(env);
  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);

  const since = Number(body.since) || 0;
  const changes = body.changes || {};
  const deletions = body.deletions || {};
  const accepted = {};
  const rejected = {};
  const stockAliases = Object.create(null);
  const aliasRows = Object.create(null);
  const versionTouches = {};
  let written = 0;

  const statements = [];

  for (const collection of Object.keys(changes)) {
    if (COLLECTIONS.indexOf(collection) === -1) continue;
    const list = Array.isArray(changes[collection]) ? changes[collection] : [];
    accepted[collection] = [];
    rejected[collection] = [];

    for (const raw of list.slice(0, 300)) {
      const record = sanitizeRecord(raw);
      if (!record) continue;

      if (!canWrite(actor, collection, record)) {
        rejected[collection].push(record.id);
        continue;
      }

      // Продавцу запрещено менять чужие данные внутри записи
      const sellerPoints = userPointIdList(actor);
      if (actor.role === 'seller' && collection === 'sales') {
        record.userId = actor.id;
        record.userName = actor.fullName;
        if (!record.pointId && sellerPoints.length) record.pointId = sellerPoints[0];
      }
      if (actor.role === 'seller' && collection === 'expenses') {
        record.userId = actor.id;
        record.userName = actor.fullName;
        if (!record.pointId && sellerPoints.length) record.pointId = sellerPoints[0];
      }

      // Учётные записи создаются только через /api/users (с паролем).
      // Обычный sync меняет метаданные существующего сотрудника, но не
      // пароль: даже null, устаревший PBKDF2 или гонка со сбросом не
      // должны затирать пароль. Сохранение пароля атомарно на стороне SQL.
      if (collection === 'users') {
        const current = await getUserRecord(env, record.id);
        if (!current || (actor.role !== 'admin' && current.role === 'admin')) {
          rejected[collection].push(record.id);
          continue;
        }
        delete record.pass;
        delete record.password;
        statements.push(env.DB.prepare(
          "UPDATE records SET data=json_set(?, '$.pass', json_extract(data,'$.pass')), updated_at=? " +
          "WHERE collection='users' AND id=? AND deleted_at IS NULL AND updated_at<=?"
        ).bind(JSON.stringify(record), record.updatedAt, record.id, record.updatedAt));
        accepted[collection].push(record.id);
        written++;
        touchVersion(versionTouches, collection, record.updatedAt, 0);
        continue;
      }

      // Товар: не даём «бедной» записи стереть назначения на точки и категорию
      // (см. mergeProductLinks). Если поля пришлось вернуть — пишем с новой
      // отметкой времени, чтобы исправление доехало до всех устройств.
      if (collection === 'products') {
        const storedProduct = await getProductRecord(env, record.id);
        const mergedProduct = mergeProductLinks(storedProduct, record);
        if (mergedProduct.restored) {
          Object.assign(record, mergedProduct.record);
          record.updatedAt = Math.max(Number(record.updatedAt) || 0, nowMs());
        }
      }

      // Склад: не перезаписываем строку целиком, а сливаем журналы движений.
      // Иначе правка остатка, сделанная на одном устройстве, исчезает после
      // первой продажи с другого — там этой правки нет, а updatedAt новее.
      if (collection === 'stock') {
        const result = await writeStockRecord(env, record, body.stockAliasProtocol === 1);
        if (result.retry) {
          // Не подтверждаем ничего из текущего запроса: клиент повторит его.
          // Уже сохранённые движения останутся идемпотентными при повторе.
          await bumpVersions(env, versionTouches);
          return json({ error: 'Склад изменился одновременно. Повторите синхронизацию.' }, 503);
        }
        if (result.conflict) {
          await bumpVersions(env, versionTouches);
          return json({error:'На складе обнаружены несовместимые исходные остатки. Запись сохранена в очереди; требуется сверка.',code:'stock-base-conflict'},409);
        }
        if (result.rejected) {
          rejected[collection].push(record.id);
          continue;
        }
        accepted[collection].push(record.id);
        if (result.alias && result.record) {
          stockAliases[record.id] = result.alias;
          aliasRows[result.alias] = result.record;
        }
        if (result.changed) written++;
        // Даже повтор после прерванного запроса должен опубликовать версию.
        touchVersion(versionTouches, collection, result.stamp, 0);
        continue;
      }

      if (collection === 'sales') {
        // Время события и порядок доставки — разные вещи. Чек с телефона,
        // часы которого отстают, должен попасть в следующую выдачу изменений.
        // Сравниваем версии содержимого по клиентской метке, а для курсора
        // ставим серверное время приема. createdAt продажи не изменяется.
        const stamp = nowMs();
        statements.push(env.DB.prepare(
          `INSERT INTO records (collection, id, data, updated_at, deleted_at)
           VALUES (?,?,?,?,NULL)
           ON CONFLICT(collection,id) DO UPDATE SET
             data=excluded.data, updated_at=excluded.updated_at, deleted_at=NULL
           WHERE records.deleted_at IS NULL AND
             CAST(COALESCE(json_extract(records.data,'$.updatedAt'),records.updated_at) AS INTEGER) <= ?
             AND records.data <> excluded.data`
        ).bind(collection, record.id, JSON.stringify(record), stamp, record.updatedAt));
        accepted[collection].push(record.id);
        written++;
        touchVersion(versionTouches, collection, stamp, 0);
        continue;
      }

      statements.push(
        env.DB.prepare(
          `INSERT INTO records (collection, id, data, updated_at, deleted_at)
           VALUES (?,?,?,?,NULL)
           ON CONFLICT(collection, id) DO UPDATE SET
             data = excluded.data,
             updated_at = excluded.updated_at,
             deleted_at = NULL
           WHERE excluded.updated_at >= records.updated_at`
        ).bind(collection, record.id, JSON.stringify(record), record.updatedAt)
      );
      accepted[collection].push(record.id);
      written++;
      touchVersion(versionTouches, collection, Number(record.updatedAt) || 0, 0);
    }
  }

  const tombstoneTime = nowMs();

  for (const collection of Object.keys(deletions)) {
    if (COLLECTIONS.indexOf(collection) === -1) continue;
    const ids = Array.isArray(deletions[collection]) ? deletions[collection] : [];
    accepted[collection] = accepted[collection] || [];
    rejected[collection] = rejected[collection] || [];

    for (const id of ids.slice(0, 300)) {
      if (!id) continue;

      if (actor.role === 'seller') {
        rejected[collection].push(id);
        continue;
      }
      if (actor.role === 'dev') {
        if (DEV_FORBIDDEN_COLLECTIONS.indexOf(collection) !== -1) { rejected[collection].push(id); continue; }
        if (collection === 'users') {
          const target = await getUserRecord(env, id);
          if (target && target.role === 'admin') { rejected[collection].push(id); continue; }
        }
      }

      if (collection === 'users') {
        const target = await getUserRecord(env, id);
        const demoAdmin = target && (target.demo === true || String(target.username || '').toLowerCase() === 'demo');
        if (target && target.role === 'admin' && !demoAdmin && (await countAdmins(env)) <= 1) {
          rejected[collection].push(id);
          continue;
        }
      }

      statements.push(
        env.DB.prepare(
          "UPDATE records SET deleted_at=?, updated_at=? WHERE collection=? AND id=?"
        ).bind(tombstoneTime, tombstoneTime, collection, id)
      );
      accepted[collection].push(id);
      touchVersion(versionTouches, collection, 0, tombstoneTime);
    }
  }

  if (statements.length) {
    // D1 выполняет пакеты атомарно
    for (let i = 0; i < statements.length; i += 50) {
      await env.DB.batch(statements.slice(i, i + 50));
    }
  }
  // В том числе условные записи склада, сделанные вне общего пакета.
  await bumpVersions(env, versionTouches);

  // Режим «только отправка»: устройство присылает своё, но ничего не забирает.
  // Записи на лимит почти не влияют, а чтения — основной расход, поэтому
  // частые отправки делаются именно так.
  // справочники изменились → двигаем версию, чтобы другие устройства
  // увидели это за секунды, не читая базу
  const touchedCatalog = Object.keys(accepted).some(function (name) {
    return CATALOG_SET.indexOf(name) !== -1 && (accepted[name] || []).length > 0;
  });
  if (touchedCatalog) await bumpCatalogVersion(env);

  const pushOnly = body.mode === 'push';
  const only = Array.isArray(body.only)
    ? body.only.filter(function (name) { return COLLECTIONS.indexOf(name) !== -1; }).slice(0, 8)
    : null;

  if (pushOnly) {
    if (written) {
      await audit(env, actor, 'sync.push', null, null, request.headers.get('CF-Connecting-IP'));
    }
    return json({
      ok: true,
      serverTime: nowMs(),
      mode: 'push',
      cursor: since,
      version: await dataVersion(env).catch(function () { return { v: 0, d: 0 }; }),
      device: await noteDevice(env, actor, body.deviceId, body.appVersion, body.platform),
      accepted: accepted,
      rejected: rejected,
      changes: Object.keys(aliasRows).length ? {stock:Object.values(aliasRows)} : {},
      stockAliases: stockAliases,
      deletions: {},
      hasMore: false,
      written: written,
      user: publicUser(actor)
    });
  }

  // Протокол v2: переносим точную позицию (время, коллекция, id) между
  // страницами. Перекрытие только на первой странице; фильтрация прав не
  // влияет на движение курсора. Объединяем записи и tombstones одним порядком.
  // Старые приложения продолжают получать прежний формат ниже.
  if (body.pullProtocol === 2) {
    const from = body.repairFromStart === true ? 0 : Math.max(0, since - SYNC_OVERLAP_MS);
    const page = body.pullPage;
    if (page && (!Number.isSafeInteger(page.after) || page.after <= from ||
        COLLECTIONS.indexOf(page.collection) === -1 || typeof page.id !== 'string' ||
        !page.id || page.id.length > 512 ||
        (only && only.length && only.indexOf(page.collection) === -1))) {
      return json({ error: 'Некорректный курсор страницы синхронизации' }, 400);
    }
    const filter = only && only.length ? ' AND collection IN (' + only.map(() => '?').join(',') + ')' : '';
    const afterSql = page
      ? 'updated_at >= ? AND (updated_at > ? OR (updated_at = ? AND (collection > ? OR (collection = ? AND id > ?))))'
      : 'updated_at > ?';
    const args = page
      ? [page.after,page.after,page.after,page.collection,page.collection,page.id]
      : [from];
    const pullVersion = await dataVersion(env).catch(() => ({v:0,d:0}));
    const pullCollections = body.versions === true ? await catalogVersions(env) : null;
    const found = await env.DB.prepare(
      'SELECT collection,id,data,updated_at,deleted_at FROM records WHERE ' + afterSql +
      filter + ' ORDER BY updated_at, collection, id LIMIT ?'
    ).bind(...args,...(only && only.length ? only : []),PULL_LIMIT+1).all();
    const allRows = found.results || [];
    const rows = allRows.slice(0,PULL_LIMIT);
    const more = allRows.length > PULL_LIMIT;
    const last = rows.length ? rows[rows.length-1] : null;
    const extra = actor.role === 'seller' && rows.some(r => r.collection === 'products' && !r.deleted_at)
      ? await sellerStockScope(env,actor) : null;
    const serverChanges = {}, serverDeletions = {};
    let maxUpdated = Math.max(since, page ? page.after : 0);
    for (const row of rows) {
      maxUpdated = Math.max(maxUpdated, Number(row.updated_at) || 0);
      try {
        const record = JSON.parse(row.data);
        if (row.deleted_at) {
          if (actor.role === 'seller' &&
              (SELLER_COLLECTIONS.indexOf(row.collection) === -1 ||
               !scopeRecordsForActor(actor,row.collection,[record],extra).length)) continue;
          (serverDeletions[row.collection] || (serverDeletions[row.collection] = [])).push(row.id);
        } else {
          const scoped = scopeRecordsForActor(actor,row.collection,[record],extra)[0];
          if (scoped) (serverChanges[row.collection] || (serverChanges[row.collection] = [])).push(scoped);
        }
      } catch (e) { /* одна повреждённая запись не блокирует остальные */ }
    }
    if (Object.keys(aliasRows).length) {
      const list = serverChanges.stock || [];
      const seen = new Set(list.map(row => row.id));
      serverChanges.stock = list.concat(Object.values(aliasRows).filter(row => !seen.has(row.id)));
    }
    noteRows(allRows.length+12,0);
    if (written) await audit(env, actor, 'sync.push', null, null, request.headers.get('CF-Connecting-IP'));
    return json({
      ok:true, serverTime:nowMs(), pullProtocol:2,
      cursor: more || (only && only.length) ? since : maxUpdated,
      pullCursor:maxUpdated,
      nextPullPage: more && last ? {after:Number(last.updated_at),collection:last.collection,id:last.id} : null,
      version:pullVersion, collections:pullCollections, scanned:allRows.length,
      device:await noteDevice(env,actor,body.deviceId,body.appVersion,body.platform),
      accepted,rejected,changes:serverChanges,stockAliases,deletions:serverDeletions,hasMore:more,written,user:publicUser(actor)
    });
  }

  // ---- отдаём изменения другим устройствам ----
  // продавцу товар нужен и тогда, когда привязка к точке потерялась,
  // но остаток на его точке есть — собираем такие товары один раз
  // снимок остатков нужен только на полной выборке: он дорогой по лимиту D1
  const extraScope = (actor.role === 'seller' && since === 0) ? await sellerStockScope(env, actor) : null;
  const pullSince = Math.max(0, since - SYNC_OVERLAP_MS);
  const collectionFilter = (only && only.length)
    ? ' AND collection IN (' + only.map(function () { return '?'; }).join(',') + ')'
    : '';
  const pullStatement = env.DB.prepare(
    "SELECT collection, id, data, updated_at FROM records WHERE updated_at > ? AND deleted_at IS NULL" +
    collectionFilter + " ORDER BY updated_at LIMIT ?"
  );
  const rows = await pullStatement.bind.apply(pullStatement, [pullSince].concat(only && only.length ? only : [], [PULL_LIMIT])).all();
  noteRows((rows && rows.results ? rows.results.length : 0) + 12, 0);

  const serverChanges = {};
  let maxUpdated = since;
  for (const row of (rows.results || [])) {
    if (row.updated_at > maxUpdated) maxUpdated = row.updated_at;
    try {
      const record = JSON.parse(row.data);
      const scoped = scopeRecordsForActor(actor, row.collection, [record], extraScope)[0];
      if (!scoped) continue;
      if (!serverChanges[row.collection]) serverChanges[row.collection] = [];
      serverChanges[row.collection].push(scoped);
    } catch (e) { /* пропускаем битую строку */ }
    if (row.updated_at > maxUpdated) maxUpdated = row.updated_at;
  }

  const tombStatement = env.DB.prepare(
    "SELECT collection, id, deleted_at FROM records WHERE deleted_at > ?" +
    collectionFilter + " ORDER BY deleted_at LIMIT ?"
  );
  const tombRows = await tombStatement.bind.apply(tombStatement, [pullSince].concat(only && only.length ? only : [], [PULL_LIMIT])).all();

  const serverDeletions = {};
  for (const row of (tombRows.results || [])) {
    if (actor.role === 'seller' && SELLER_COLLECTIONS.indexOf(row.collection) === -1) continue;
    if (!serverDeletions[row.collection]) serverDeletions[row.collection] = [];
    serverDeletions[row.collection].push(row.id);
    if (row.deleted_at > maxUpdated) maxUpdated = row.deleted_at;
  }

  if (written) {
    await audit(env, actor, 'sync.push', null, null, request.headers.get('CF-Connecting-IP'));
  }

  return json({
    ok: true,
    serverTime: nowMs(),
    // Курсор двигаем только по реально отданным записям (с запасом 500 мс).
    // Раньше он прыгал на nowMs()-1000, и если другое устройство успевало
    // записать данные с чуть более старым updated_at, они больше никогда
    // не попадали в выборку — устройства переставали видеть правки друг друга.
    cursor: cursorAfterPull({ since: since, maxUpdated: maxUpdated, partial: !!(only && only.length) }),
    version: await dataVersion(env).catch(function () { return { v: 0, d: 0 }; }),
    collections: body.versions === true ? await catalogVersions(env) : null,
    device: await noteDevice(env, actor, body.deviceId, body.appVersion, body.platform),
    accepted: accepted,
    rejected: rejected,
    changes: serverChanges,
    deletions: serverDeletions,
    hasMore: (rows.results || []).length >= PULL_LIMIT,
    written: written,
    user: publicUser(actor)
  });
}

/**
 * Полный снимок — постранично, по коллекциям, без OFFSET.
 *
 * Раньше здесь стояло `LIMIT 20000` на всю базу. Как только записей стало
 * больше, клиент получал обрезанный снимок и (хуже) заменял им локальные
 * коллекции — то есть старые продажи «пропадали». Теперь:
 *   • страница за страницей по (updated_at, id) — индексный диапазон, без скана;
 *   • клиент идёт по коллекциям до hasMore = false;
 *   • обрезать нечем: сколько есть, столько и отдаём.
 *
 * GET /api/bootstrap                        → список коллекций и размер страницы
 * GET /api/bootstrap?collection=sales&limit=500&after=…&afterId=… → страница
 */
async function handleBootstrap(env, actor, url) {
  await ensureIndexes(env);
  const params = (url && url.searchParams) || new URLSearchParams();
  const collection = params.get('collection');
  const limit = Math.min(1000, Math.max(50, Number(params.get('limit')) || 500));

  if (!collection) {
    return json({
      ok: true,
      paged: true,
      serverTime: nowMs(),
      limit: limit,
      collections: COLLECTIONS.slice(),
      user: publicUser(actor)
    });
  }
  if (COLLECTIONS.indexOf(collection) === -1) {
    return json({ error: 'Неизвестная коллекция: ' + collection }, 400);
  }

  const after = Number(params.get('after')) || 0;
  const afterId = String(params.get('afterId') || '');
  const extraScope = actor.role === 'seller' ? await sellerStockScope(env, actor) : null;

  const where = after
    ? 'collection = ? AND deleted_at IS NULL AND (updated_at > ? OR (updated_at = ? AND id > ?))'
    : 'collection = ? AND deleted_at IS NULL';
  const bind = after
    ? [collection, after, after, afterId, limit + 1]
    : [collection, limit + 1];

  const stmt = env.DB.prepare(
    'SELECT id, data, updated_at FROM records WHERE ' + where + ' ORDER BY updated_at, id LIMIT ?'
  );
  const rows = await stmt.bind.apply(stmt, bind).all();

  const list = (rows && rows.results) || [];
  const hasMore = list.length > limit;
  const page = hasMore ? list.slice(0, limit) : list;
  const out = [];
  let last = null;

  for (const row of page) {
    last = row;
    try {
      const record = JSON.parse(row.data);
      const scoped = scopeRecordsForActor(actor, collection, [record], extraScope)[0];
      if (!scoped) continue;
      out.push(scoped);
    } catch (e) { /* битую строку пропускаем, страницу не ломаем */ }
  }

  return json({
    ok: true,
    collection: collection,
    count: out.length,
    scanned: page.length,
    hasMore: hasMore,
    next: last ? { after: Number(last.updated_at) || 0, afterId: String(last.id) } : null,
    serverTime: nowMs(),
    changes: (function () { const one = {}; one[collection] = out; return one; })()
  });
}

/* ============================ инициализация базы ============================ */

/**
 * Разовая заливка чистой базы: схема + сотрудники.
 *
 * Нужна, когда нет доступа к Cloudflare API (нет токена с правом D1), но воркер
 * уже привязан к базе. Выполняет присланный список SQL-запросов по порядку.
 *
 * Защита: ключ INIT_KEY из переменных воркера. Если база уже не пустая —
 * отказывается работать (409), чтобы нельзя было перезаписать живые данные.
 * findUserByUsername и остальные запросы к пустой базе не ломают инициализацию.
 */
async function handleInit(request, env) {
  const expected = env.INIT_KEY;
  if (!expected) return json({ error: 'Инициализация отключена: не задан INIT_KEY' }, 403);

  const url = new URL(request.url);
  const given = url.searchParams.get('key') || request.headers.get('x-init-key') || '';
  if (!timingSafeEqual(given, expected)) return json({ error: 'Неверный ключ инициализации' }, 403);

  if (!env.DB) return json({ error: 'Не подключена база D1 (binding DB)' }, 500);

  const body = await request.json().catch(function () { return null; });
  if (!body) return json({ error: 'Некорректный запрос' }, 400);

  // Сброс пароля по ключу инициализации: единственный способ вернуть вход,
  // когда админский пароль забыт, а доступа к самой базе D1 нет.
  if (body.action === 'set-password') {
    return handleInitSetPassword(body, env);
  }
  if (body.action === 'list-users') {
    return handleInitListUsers(env);
  }
  if (body.action === 'create-user') {
    return handleInitCreateUser(body, env);
  }
  if (body.action === 'assign-points') {
    return handleInitAssignPoints(body, env);
  }

  if (!Array.isArray(body.statements)) {
    return json({ error: 'Ожидается {"statements": ["SQL", …]}' }, 400);
  }

  let users = 0;
  try { users = await countUsers(env); } catch (e) { users = 0; }
  if (users > 0 && body.force !== true) {
    return json({ error: 'База уже инициализирована', users: users }, 409);
  }

  const applied = [];
  const failed = [];
  const list = body.statements.slice(0, 500);

  for (const statement of list) {
    if (typeof statement !== 'string' || !statement.trim()) continue;
    try {
      await env.DB.prepare(statement).run();
      applied.push(statement.slice(0, 60));
    } catch (err) {
      failed.push({ sql: statement.slice(0, 60), error: String(err && err.message || err) });
    }
  }

  let after = -1;
  try { after = await countUsers(env); } catch (e) { after = -1; }

  return json({
    ok: failed.length === 0,
    applied: applied.length,
    failed: failed,
    users: after
  }, failed.length ? 207 : 200);
}


/**
 * Ставит пароль пользователю по ключу инициализации.
 *
 * Берёт ВСЕ записи с таким логином (в базе бывают дубли) — иначе вход может
 * попасть в старую запись с другим паролем. Ровно так и вышло с owner:
 * пароль сбрасывался на дубле.
 */
async function handleInitSetPassword(body, env) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) {
    return json({ error: 'Нужны username и password' }, 400);
  }
  const rows = await env.DB.prepare(
    "SELECT id, data FROM records WHERE collection='users' AND lower(json_extract(data,'$.username'))=lower(?) AND deleted_at IS NULL"
  ).bind(username).all();

  const list = rows.results || [];
  if (!list.length) return json({ error: 'Пользователь не найден', username: username }, 404);

  const pass = await hashPassword(password, env);
  let updated = 0;
  const ids = [];
  for (const row of list) {
    let record;
    try { record = JSON.parse(row.data); } catch (e) { continue; }
    record.pass = pass;
    record.updatedAt = nowMs();
    await env.DB.prepare(
      "UPDATE records SET data=?, updated_at=? WHERE collection='users' AND id=?"
    ).bind(JSON.stringify(record), record.updatedAt, row.id).run();
    updated++;
    ids.push(row.id);
  }
  return json({ ok: true, username: username, records: updated, ids: ids });
}

/** Логины и роли без паролей — чтобы видеть, кто вообще есть в базе. */
async function handleInitListUsers(env) {
  const rows = await env.DB.prepare(
    "SELECT id, data FROM records WHERE collection='users' AND deleted_at IS NULL ORDER BY id"
  ).all();
  const users = [];
  for (const row of (rows.results || [])) {
    try {
      const record = JSON.parse(row.data);
      users.push({
        id: row.id,
        username: record.username,
        role: record.role,
        fullName: record.fullName,
        pointId: record.pointId || null,
        pointIds: record.pointIds || []
      });
    } catch (e) { /* ignore */ }
  }
  return json({ ok: true, count: users.length, users: users });
}


/**
 * Создаёт пользователя по ключу инициализации.
 *
 * Нужно, чтобы завести админа в базе, где его нет, не имея доступа к D1.
 * Если такой логин уже есть — 409, ничего не перезаписываем.
 */
async function handleInitCreateUser(body, env) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return json({ error: 'Нужны username и password' }, 400);
  // здесь порог ниже, чем в приложении: у части сотрудников пароль короче шести
  // символов (например, owner/owner), и админ должен иметь возможность их завести
  if (password.length < 4) return json({ error: 'Пароль — минимум 4 символа' }, 400);

  const role = USER_ROLES.indexOf(body.role) !== -1 ? body.role : 'admin';
  const existing = await findUserByUsername(env, username);
  if (existing) return json({ error: 'Такой логин уже есть', username: username, id: existing.id }, 409);

  const pointIds = Array.isArray(body.pointIds) ? body.pointIds.filter(Boolean) : [];
  const now = nowMs();
  const record = {
    id: 'user-init-' + Math.random().toString(36).slice(2, 10),
    fullName: String(body.fullName || username),
    username: username,
    pass: await hashPassword(password, env),
    role: role,
    pointId: pointIds[0] || null,
    pointIds: pointIds,
    workStart: '',
    workEnd: '',
    createdAt: now,
    updatedAt: now
  };

  await env.DB.prepare(
    'INSERT INTO records (collection, id, data, updated_at, deleted_at) VALUES (?, ?, ?, ?, NULL)'
  ).bind('users', record.id, JSON.stringify(record), now).run();

  return json({ ok: true, id: record.id, username: username, role: role, pointIds: pointIds });
}


/** Нормализованное ФИО для сопоставления: регистр, ё, лишние знаки. */
function normalizePersonName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Переносит точки продаж на заготовки аккаунтов (логин = пароль).
 *
 * В базе после переезда живут два набора: настоящие аккаунты с точками и
 * заготовки без точек. Продавцу нужны заготовки — значит точки надо взять у
 * однофамильца из настоящих. Сопоставляем по ФИО; если имя записано иначе,
 * человек попадёт в отчёт как «без пары», и его точку назначат руками.
 *
 * body: { usernames: [...], apply: true|false }
 */
async function handleInitAssignPoints(body, env) {
  const usernames = Array.isArray(body.usernames) ? body.usernames.map((u) => String(u).toLowerCase()) : [];
  if (!usernames.length) return json({ error: 'Нужен список логинов заготовок (usernames)' }, 400);

  const rows = await env.DB.prepare(
    "SELECT id, data FROM records WHERE collection='users' AND deleted_at IS NULL"
  ).all();
  const records = [];
  for (const row of (rows.results || [])) {
    try {
      const record = JSON.parse(row.data);
      record._id = row.id;
      records.push(record);
    } catch (e) { /* ignore */ }
  }

  const isSeed = (record) => usernames.indexOf(String(record.username || '').toLowerCase()) !== -1;
  const pointList = (record) => (Array.isArray(record.pointIds) ? record.pointIds.filter(Boolean) : (record.pointId ? [record.pointId] : []));

  const sources = {};
  for (const record of records) {
    if (isSeed(record)) continue;
    const list = pointList(record);
    if (!list.length) continue;
    const key = normalizePersonName(record.fullName);
    if (!key) continue;
    if (!sources[key] || pointList(sources[key]).length < list.length) sources[key] = record;
  }

  const plan = [];
  const unmatched = [];
  const already = [];
  for (const record of records) {
    if (!isSeed(record)) continue;
    const list = pointList(record);
    if (list.length) { already.push({ username: record.username, pointIds: list }); continue; }
    const source = sources[normalizePersonName(record.fullName)];
    if (!source) { unmatched.push({ username: record.username, fullName: record.fullName }); continue; }
    plan.push({
      username: record.username,
      fullName: record.fullName,
      from: source.username,
      pointIds: pointList(source)
    });
  }

  let applied = 0;
  if (body.apply === true) {
    const now = nowMs();
    for (const item of plan) {
      for (const record of records) {
        if (String(record.username || '').toLowerCase() !== String(item.username).toLowerCase()) continue;
        const recordId = record._id;
        const next = Object.assign({}, record);
        delete next._id;
        next.pointId = item.pointIds[0] || null;
        next.pointIds = item.pointIds;
        next.updatedAt = now;
        await env.DB.prepare(
          "UPDATE records SET data=?, updated_at=? WHERE collection='users' AND id=?"
        ).bind(JSON.stringify(next), now, recordId).run();
        applied++;
      }
    }
  }

  return json({ ok: true, applied: applied, planned: plan.length, plan: plan, alreadyHavePoints: already.length, unmatched: unmatched });
}

/* ============================ роутер ============================ */

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (path === '/' || path === '/api/health') {
    let users = -1;
    let dbError = null;
    if (env.DB) {
      try { users = await countUsers(env); } catch (e) { users = -1; dbError = String(e && e.message || e); }
    }
    return json({
      ok: !!env.DB && users >= 0,
      app: 'POS Контроль API',
      version: API_VERSION,
      time: nowMs(),
      users: users,
      hasSecret: !!env.JWT_SECRET,
      db: !!env.DB,
      dbBinding: env.DB ? (env._boundAs || 'DB') : null,
      dbError: dbError,
      features: ['init', 'db-alias', 'health', 'revenue', 'versions', 'paged-bootstrap', 'budget', 'product-links'],
      photos: !!env.PHOTOS,
      bindings: Object.keys(env).filter(function (k) { return k === k.toUpperCase() && k.length <= 12; })
    });
  }

  if (path === '/api/init' && (method === 'POST' || method === 'GET')) return handleInit(request, env);
  if (path === '/api/stats' && method === 'GET') return handleStats(env);

  if (path === '/api/register' && method === 'POST') return afterCatalogWrite(await handleRegister(request, env), env);
  if (path === '/api/login' && method === 'POST') return handleLogin(request, env);

  const auth = await authenticate(request, env);
  if (auth.error) return json({ error: auth.error }, auth.status);
  const actor = auth.user;

  if (path === '/api/me' && method === 'GET') {
    return json({ ok: true, user: publicUser(actor) });
  }
  if (path === '/api/ping' && method === 'GET') return handlePing(env, actor, url);
  if (path === '/api/budget' && method === 'GET') return handleBudget(env);
  if (path === '/api/revenue' && method === 'GET') return handleRevenue(env, actor, url);
  if (path === '/api/devices' && method === 'GET') return handleDevices(env, actor);
  if (path === '/api/photos' && method === 'POST') return handlePhotoUpload(request, env);
  if (path === '/api/sync' && method === 'POST') return handleSync(request, env, actor);
  if (path === '/api/bootstrap' && method === 'GET') return handleBootstrap(env, actor, url);
  if (path === '/api/password' && method === 'POST') return afterCatalogWrite(await handleChangePassword(request, env, actor), env);
  if (path === '/api/users/password' && method === 'POST') return afterCatalogWrite(await handleResetPassword(request, env, actor), env);
  if (path === '/api/users' && method === 'POST') return afterCatalogWrite(await handleCreateUser(request, env, actor), env);
  if (path === '/api/users/update' && method === 'POST') return afterCatalogWrite(await handleUpdateUser(request, env, actor), env);

  return json({ error: 'Метод не найден: ' + method + ' ' + path }, 404);
}

/**
 * Имя привязки D1 может быть разным: в конфиге это DB, а в панели Cloudflare
 * привязку часто называют POS_BASE — берём ту, которая есть.
 */
const DB_BINDINGS = ['DB', 'POS_BASE', 'DATABASE', 'D1'];

function normalizeEnv(env) {
  if (!env || env.DB) return env;
  for (const name of DB_BINDINGS) {
    if (env[name]) {
      const patched = Object.create(env);
      patched.DB = env[name];
      patched._boundAs = name;
      return patched;
    }
  }
  return env;
}

export default {
  async fetch(request, env, ctx) {
    try {
      env = normalizeEnv(env);

      // /api/health отвечает всегда: по нему видно, доехал ли код и есть ли база
      const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
      if (!env.DB && path !== '/' && path !== '/api/health') {
        return withCors(json({
          error: 'Не подключена база D1 (binding DB)',
          hint: 'Добавьте привязку D1 (DB или POS_BASE) в настройках воркера или в wrangler.toml'
        }, 500), request);
      }
      if (!env.JWT_SECRET) return withCors(json({ error: 'Не задан секрет JWT_SECRET' }, 500), request);

      // Версия справочников: одно чтение KV, база не участвует.
      // По ней устройства узнают о новых сотрудниках и привязках за секунды.
      if (path === '/api/catalog-version' && request.method === 'GET') {
        const auth = request.headers.get('Authorization') || '';
        const token = auth.replace(/^Bearer\s+/i, '');
        const payload = token ? await verifyToken(token, env.JWT_SECRET) : null;
        if (!payload) return withCors(json({ error: 'Требуется авторизация' }, 401), request);
        return withCors(json({ ok: true, v: await readCatalogVersion(env) }), request);
      }

      // Снимок открывается по прямой ссылке — в том числе тегом <img>, который
      // не умеет присылать токен. Адрес — хеш содержимого, то есть неугадываемый.
      if (path.indexOf('/api/photos/') === 0 && request.method === 'GET') {
        return withCors(await handlePhotoGet(env, path.slice('/api/photos/'.length)), request);
      }

      const contentLength = Number(request.headers.get('content-length') || 0);
      if (contentLength > MAX_BODY_BYTES) {
        return withCors(json({ error: 'Слишком большой запрос' }, 413), request);
      }

      // Пинг — самый частый запрос. Правки редкие, поэтому ответ на 15 секунд
      // кладём в кэш Cloudflare: десятки устройств получают его без чтения D1.
      // ?fresh=1 — принудительно мимо кэша (кнопка «Обновить данные»).
      const pingUrl = new URL(request.url);
      const canCachePing = path === '/api/ping' && request.method === 'GET' &&
        !pingUrl.searchParams.get('d') && !pingUrl.searchParams.get('fresh');
      if (canCachePing) {
        try {
          const cache = caches.default;
          const key = new Request('https://ping-cache.internal/ping?v=1', { method: 'GET' });
          const hit = await cache.match(key);
          if (hit) return withCors(hit, request);
          const fresh = await route(request, env);
          if (fresh.status === 200) {
            const body = await fresh.text();
            const headers = {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'public, max-age=15'
            };
            await cache.put(key, new Response(body, { status: 200, headers: headers }));
            return withCors(new Response(body, { status: 200, headers: headers }), request);
          }
          return withCors(fresh, request);
        } catch (e) {
          // кэша нет (локальный запуск) — обычный путь
        }
      }

      const response = await route(request, env);
      flushUsage(env, ctx);
      return withCors(response, request);
    } catch (err) {
      const details = err && err.message ? String(err.message) : String(err);
      if (isQuotaError(err)) {
        // бесплатный лимит D1 на сегодня кончился — это не поломка, а ожидание
        return withCors(json({
          ok: false,
          code: 'db-quota',
          error: 'Дневной лимит базы исчерпан — данные обновятся после 05:00 по Актобе (полночь UTC)',
          details: details,
          resetAt: nextQuotaResetAt()
        }, 503), request);
      }
      return withCors(json({
        error: 'Внутренняя ошибка сервера',
        details: details
      }, 500), request);
    }
  }
};
