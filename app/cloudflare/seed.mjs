#!/usr/bin/env node
/**
 * Генератор SQL для чистой базы Cloudflare D1.
 *
 * Берёт список сотрудников из репозитория (docs/team/сотрудники-логины.csv),
 * считает хеши паролей РОВНО так же, как их считает воркер
 * (HMAC-SHA256 «перец» из JWT_SECRET → PBKDF2-SHA256 10 000 итераций),
 * и печатает готовые INSERT-ы для records.
 *
 * Использование:
 *   node app/cloudflare/seed.mjs --secret "$JWT_SECRET" --out seed.sql \
 *        [--admin-login owner] [--admin-password owner] [--admin-name "Владелец"] \
 *        [--csv docs/team/сотрудники-логины.csv]
 *
 * Ничего не печатает в stdout, кроме служебных строк: сам SQL уходит в --out,
 * поэтому пароли не попадают в логи CI.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const ITERATIONS = 10000;

/* Точки продаж компании — те же пять, что в инструкции для сотрудников */
const POINTS = [
  { id: 'pt-keruen', name: 'Керуен' },
  { id: 'pt-sky', name: 'Sky' },
  { id: 'pt-mykids', name: 'My Kids' },
  { id: 'pt-dalida', name: 'Dalida Plaza' },
  { id: 'pt-elegant', name: 'Elegant Park' }
];

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value === undefined ? fallback : value;
}

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Тот же алгоритм, что в app/cloudflare/worker.js → hashPassword() */
function hashPassword(password, secret) {
  const peppered = crypto.createHmac('sha256', secret).update(String(password)).digest();
  const salt = crypto.randomBytes(16);
  const bits = crypto.pbkdf2Sync(peppered, salt, ITERATIONS, 32, 'sha256');
  return 'pbkdf2$' + ITERATIONS + '$' + b64url(salt) + '$' + b64url(bits);
}

/** Мини-парсер CSV: поля в кавычках, запятые внутри кавычек, BOM, CRLF */
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r') continue;
    if (ch === '\n') { row.push(field); field = ''; rows.push(row); row = []; continue; }
    field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length && r.some(c => c.trim() !== ''));
}

function sqlString(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function insertRecord(collection, id, data, stamp) {
  return 'INSERT INTO records (collection, id, data, updated_at, deleted_at) VALUES (' +
    sqlString(collection) + ', ' + sqlString(id) + ', ' + sqlString(JSON.stringify(data)) + ', ' +
    stamp + ', NULL) ON CONFLICT(collection, id) DO NOTHING;';
}

function main() {
  const secret = arg('secret', '');
  if (!secret) {
    console.error('Не задан --secret (JWT_SECRET). Хеши паролей от него зависят.');
    process.exit(1);
  }

  const csvPath = path.resolve(ROOT, arg('csv', 'docs/team/сотрудники-логины.csv'));
  if (!fs.existsSync(csvPath)) {
    console.error('Не найден файл со сотрудниками: ' + csvPath);
    process.exit(1);
  }

  const adminLogin = arg('admin-login', 'owner').trim();
  const adminPassword = arg('admin-password', 'owner');
  const adminName = arg('admin-name', 'Владелец').trim();

  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const header = rows.shift().map(h => h.trim());
  const col = {
    name: header.findIndex(h => /^Имя/i.test(h)),
    login: header.findIndex(h => /^Логин/i.test(h)),
    role: header.findIndex(h => /^Роль/i.test(h)),
    password: header.findIndex(h => /^Пароль/i.test(h)),
    id: header.findIndex(h => /^ID/i.test(h))
  };
  if (col.login === -1 || col.name === -1) {
    console.error('В CSV не найдены колонки «Имя» и «Логин». Заголовок: ' + header.join(', '));
    process.exit(1);
  }

  const stamp = Number(arg('now', String(Date.now())));
  const lines = [];
  const seen = new Set();
  const accounts = [];

  lines.push('-- POS Контроль: чистая база D1');
  lines.push('-- Сотрудники из docs/team/сотрудники-логины.csv + администратор + точки продаж');
  lines.push('-- Пароли не меняются: вход теми же логинами и паролями.');
  lines.push('');

  // владелец — администратор
  const adminId = 'user-owner-' + crypto.createHash('sha256').update(adminLogin).digest('hex').slice(0, 10);
  if (!seen.has(adminLogin.toLowerCase())) {
    seen.add(adminLogin.toLowerCase());
    accounts.push({
      id: adminId,
      fullName: adminName,
      username: adminLogin,
      role: 'admin',
      password: adminPassword
    });
  }

  rows.forEach(row => {
    const login = (row[col.login] || '').trim();
    if (!login) return;
    if (seen.has(login.toLowerCase())) return;   // дублей в чистой базе быть не должно
    seen.add(login.toLowerCase());
    accounts.push({
      id: (col.id !== -1 && (row[col.id] || '').trim()) || ('user-' + crypto.createHash('sha256').update(login).digest('hex').slice(0, 12)),
      fullName: (row[col.name] || login).trim(),
      username: login,
      role: normalizeRole(col.role !== -1 ? row[col.role] : ''),
      password: (col.password !== -1 && (row[col.password] || '').length ? row[col.password] : login)
    });
  });

  accounts.forEach(account => {
    const user = {
      id: account.id,
      fullName: account.fullName,
      username: account.username,
      pass: hashPassword(account.password, secret),
      role: account.role,
      pointId: null,
      pointIds: [],
      workStart: '',
      workEnd: '',
      createdAt: stamp,
      updatedAt: stamp
    };
    lines.push(insertRecord('users', account.id, user, stamp));
  });

  lines.push('');
  POINTS.forEach(point => {
    lines.push(insertRecord('points', point.id, {
      id: point.id,
      name: point.name,
      address: '',
      lat: null,
      lng: null,
      createdAt: stamp,
      updatedAt: stamp
    }, stamp));
  });

  lines.push('');
  lines.push("INSERT INTO meta (key, value) VALUES ('schema_version', '1') ON CONFLICT(key) DO NOTHING;");
  lines.push('');

  const out = arg('out', '');
  const sql = lines.join('\n');
  if (out) {
    fs.writeFileSync(out, sql);
    console.error('seed.sql: сотрудников ' + accounts.length + ' (админ ' + adminLogin + '), точек ' + POINTS.length);
  } else {
    process.stdout.write(sql);
  }
}

function normalizeRole(value) {
  const role = String(value || '').trim().toLowerCase();
  return ['admin', 'dev', 'seller'].indexOf(role) === -1 ? 'seller' : role;
}

main();
