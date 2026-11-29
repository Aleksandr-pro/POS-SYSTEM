#!/usr/bin/env node
/**
 * Заливка чистой базы через сам воркер (без Cloudflare API и без токена).
 *
 * Зачем: если у токена нет права D1, базу нельзя наполнить через API Cloudflare.
 * Но у воркера уже есть привязка к базе — значит SQL можно отправить ему,
 * а он выполнит запросы через env.DB.
 *
 * Использование:
 *   node scripts/db-init.mjs --url https://pos-system.my-tt-accaunt235.workers.dev \
 *        --key '<INIT_KEY>' [--force] [--dry-run]
 *
 * Читает app/cloudflare/schema.sql и app/cloudflare/seed.sql, режет на запросы
 * и отправляет пачками по 40.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value === undefined ? fallback : value;
}

const hasFlag = (name) => process.argv.indexOf('--' + name) !== -1;

/** Режет SQL на отдельные запросы: учитывает кавычки и комментарии -- */
export function splitStatements(sql) {
  const statements = [];
  let current = '';
  let inString = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (!inString && ch === '-' && next === '-') {
      // комментарий до конца строки
      while (i < sql.length && sql[i] !== '\n') i++;
      current += '\n';
      continue;
    }
    if (ch === "'") {
      if (inString && next === "'") { current += "''"; i++; continue; }
      inString = !inString;
      current += ch;
      continue;
    }
    if (ch === ';' && !inString) {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function readSql(name) {
  return fs.readFileSync(path.join(ROOT, 'app', 'cloudflare', name), 'utf8');
}

async function main() {
  const url = String(arg('url', '')).replace(/\/+$/, '');
  const key = arg('key', '');
  const dryRun = hasFlag('dry-run');
  const force = hasFlag('force');

  if (!url) {
    console.error('Не задан --url (адрес воркера)');
    process.exit(1);
  }
  if (!key) {
    console.error('Не задан --key (INIT_KEY из переменных воркера)');
    process.exit(1);
  }

  const statements = []
    .concat(splitStatements(readSql('schema.sql')))
    .concat(splitStatements(readSql('seed.sql')));

  console.log('запросов к базе: ' + statements.length);

  if (dryRun) {
    statements.slice(0, 5).forEach((s, i) => console.log('  ' + (i + 1) + '. ' + s.slice(0, 70)));
    console.log('  … dry-run, ничего не отправлено');
    return;
  }

  const size = 40;
  let applied = 0;
  let users = null;
  const failed = [];

  for (let i = 0; i < statements.length; i += size) {
    const chunk = statements.slice(i, i + size);
    const response = await fetch(url + '/api/init?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ statements: chunk, force: force })
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409) {
      console.log('база уже инициализирована (' + data.users + ' сотрудников) — не трогаю');
      return;
    }
    if (!response.ok && response.status !== 207) {
      console.error('ошибка ' + response.status + ': ' + (data.error || JSON.stringify(data)));
      process.exit(1);
    }
    applied += data.applied || 0;
    if (typeof data.users === 'number') users = data.users;
    if (Array.isArray(data.failed)) failed.push(...data.failed);
    console.log('  пачка ' + (i / size + 1) + ': применено ' + (data.applied || 0));
  }

  console.log('итого применено: ' + applied);
  if (failed.length) {
    console.log('не выполнено: ' + failed.length);
    failed.slice(0, 10).forEach((f) => console.log('  ' + f.sql + ' → ' + f.error));
  }
  if (users !== null) console.log('сотрудников в базе: ' + users);
}

const calledDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (calledDirectly) {
  main().catch((err) => {
    console.error('не удалось: ' + (err && err.message ? err.message : err));
    process.exit(1);
  });
}
