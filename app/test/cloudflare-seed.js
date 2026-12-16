/**
 * Генератор чистой базы (app/cloudflare/seed.mjs).
 * Запуск: node test/cloudflare-seed.js   (или npm run test:seed)
 *
 * Проверяем: сотрудники из CSV попадают в SQL с прежними логинами и
 * идентификаторами, пароли хешируются ровно так, как их проверяет воркер,
 * точки продаж на месте, и ничего не ломается от кавычек в именах.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const SEED = path.join(APP, 'cloudflare', 'seed.mjs');
const SECRET = 'test-secret-для-проверки-хешей';

let passed = 0;
let failed = 0;

function ok(name, condition, extra) {
  if (condition) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra))); }
}

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(text) {
  return Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Независимая проверка хеша — по коду verifyPassword() из воркера */
function verifyPassword(password, stored, secret) {
  if (!stored || stored.indexOf('pbkdf2$') !== 0) return false;
  const parts = stored.split('$');
  const iterations = parseInt(parts[1], 10);
  if (!iterations || iterations > 100000) return false;
  const salt = b64urlDecode(parts[2]);
  const expected = parts[3];
  const peppered = crypto.createHmac('sha256', secret).update(password).digest();
  const bits = crypto.pbkdf2Sync(peppered, salt, iterations, 32, 'sha256');
  return b64url(bits) === expected;
}

function runSeed(args) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seed-')), 'seed.sql');
  execFileSync(process.execPath, [SEED].concat(args).concat(['--out', out]), { stdio: 'pipe' });
  return fs.readFileSync(out, 'utf8');
}

/** Достаём записи из SQL: collection + JSON data */
function parseRecords(sql) {
  const records = [];
  const re = /INSERT INTO records \(collection, id, data, updated_at, deleted_at\) VALUES \('([^']+)', '([^']+)', '((?:[^']|'')*)', (\d+), NULL\)/g;
  let match;
  while ((match = re.exec(sql)) !== null) {
    records.push({
      collection: match[1],
      id: match[2],
      data: JSON.parse(match[3].replace(/''/g, "'")),
      stamp: Number(match[4])
    });
  }
  return records;
}

(function main() {
  console.log('\n=== Чистая база: генератор SQL ===');

  const sql = runSeed(['--secret', SECRET, '--admin-login', 'owner', '--admin-password', 'owner-pass']);
  const records = parseRecords(sql);
  const users = records.filter(r => r.collection === 'users');
  const points = records.filter(r => r.collection === 'points');

  console.log('\n1. Состав базы');
  ok('сотрудники попали в SQL', users.length === 34, users.length);
  ok('точек продаж — пять', points.length === 5, points.map(p => p.data.name));
  ok('есть администратор', users.some(u => u.data.role === 'admin'));
  ok('остальные — продавцы', users.filter(u => u.data.role === 'seller').length === 33,
    users.filter(u => u.data.role === 'seller').length);
  ok('логины не повторяются', new Set(users.map(u => u.data.username.toLowerCase())).size === users.length);
  ok('есть запись в meta', /INSERT INTO meta/.test(sql));

  console.log('\n2. Логины и идентификаторы — как в приложении');
  const alina = users.find(u => u.data.username === 'alina');
  ok('логин alina на месте', !!alina);
  ok('id сохранён из таблицы сотрудников', alina && alina.id === 'user-mvieaaiq-ylurnJDd', alina && alina.id);
  ok('id записи совпадает с id внутри данных', alina && alina.data.id === alina.id);
  ok('имя сохранено', alina && alina.data.fullName === 'Шойнова Алина', alina && alina.data.fullName);
  const last = users.find(u => u.data.username === 'kamilla0');
  ok('последний сотрудник из таблицы тоже есть', !!last);
  ok('у сотрудников есть поля точки', alina && Array.isArray(alina.data.pointIds) && alina.data.pointId === null);

  console.log('\n3. Пароли проверяются алгоритмом воркера');
  ok('пароль alina подходит', verifyPassword('alina', alina.data.pass, SECRET));
  ok('чужой пароль не подходит', !verifyPassword('alina1', alina.data.pass, SECRET));
  ok('другой секрет не подходит', !verifyPassword('alina', alina.data.pass, SECRET + 'x'));
  ok('формат хеша: pbkdf2$10000$соль$хеш', /^pbkdf2\$10000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(alina.data.pass),
    alina.data.pass.slice(0, 24));
  const admin = users.find(u => u.data.role === 'admin');
  ok('пароль администратора задан из параметров', verifyPassword('owner-pass', admin.data.pass, SECRET));
  ok('у всех сотрудников пароль = логин', users.filter(u => u.data.role === 'seller')
    .every(u => verifyPassword(u.data.username, u.data.pass, SECRET)));

  console.log('\n4. Точки продаж');
  ok('названия точек верные',
    points.map(p => p.data.name).join(',') === 'Керуен,Sky,My Kids,Dalida Plaza,Elegant Park',
    points.map(p => p.data.name).join(','));

  console.log('\n5. Кавычки и пробелы в данных');
  {
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'csv-')), 'people.csv');
    fs.writeFileSync(tmp, '\uFEFFИмя,Логин,Роль,Пароль,ID в базе\r\n"O\'Brien, Jr","obrien","seller","obrien","user-x1"\r\n"  Пробел  ","spacey","seller","spacey","user-x2"\r\n');
    const sql2 = runSeed(['--secret', SECRET, '--admin-login', 'boss', '--csv', tmp]);
    const users2 = parseRecords(sql2).filter(r => r.collection === 'users');
    const obrien = users2.find(u => u.data.username === 'obrien');
    ok('апостроф в имени не ломает SQL', obrien && obrien.data.fullName === "O'Brien, Jr", obrien && obrien.data.fullName);
    ok('запятая внутри кавычек не режет поле', obrien && obrien.data.id === 'user-x1');
    ok('пробелы в логине обрезаны', users2.some(u => u.data.username === 'spacey'));
    ok('без секрета не работает', (() => {
      try { execFileSync(process.execPath, [SEED, '--admin-login', 'boss'], { stdio: 'pipe' }); return false; }
      catch (e) { return true; }
    })());
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
