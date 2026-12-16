#!/usr/bin/env node
/**
 * Переносит точки продаж с настоящих аккаунтов на заготовки (логин = пароль).
 *
 * Сопоставление делает воркер по ФИО — здесь только читается список заготовок
 * из app/cloudflare/seed.sql и отправляется запрос. Без --apply ничего не
 * меняется: печатается план (кто чей однофамилец и какие точки получит).
 *
 * Запуск:
 *   node scripts/sync-points.mjs --url https://… --key …            (план)
 *   node scripts/sync-points.mjs --url https://… --key … --apply    (применить)
 */

'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED = path.join(ROOT, 'app', 'cloudflare', 'seed.sql');

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && value.indexOf('--') !== 0 ? value : true;
}

/** Логины заготовок — те, что лежат в seed.sql */
function seedUsernames() {
  const text = fs.readFileSync(SEED, 'utf-8');
  const re = /'users', '[^']+', '(.+?)', \d+/g;
  const names = [];
  let match;
  while ((match = re.exec(text))) {
    const raw = match[1].replace(/''/g, "'");
    try {
      const record = JSON.parse(raw);
      if (record.username) names.push(record.username);
    } catch (e) { /* запись не разобралась — пропускаем */ }
  }
  return names;
}

async function main() {
  const url = String(arg('url', '') || '').replace(/\/+$/, '');
  const key = String(arg('key', '') || '');
  const apply = arg('apply', false) === true;

  if (!url) {
    console.error('нужен --url');
    process.exit(1);
  }
  if (!key) {
    console.error('нужен --key (INIT_KEY воркера)');
    process.exit(1);
  }

  const usernames = seedUsernames();
  console.log('заготовок в seed.sql: ' + usernames.length);
  console.log('режим: ' + (apply ? 'ПРИМЕНИТЬ' : 'только план'));

  const response = await fetch(url + '/api/init?key=' + encodeURIComponent(key), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'assign-points', usernames: usernames, apply: apply })
  });

  const data = await response.json().catch(() => ({}));
  console.log('ответ: HTTP ' + response.status);

  if (!response.ok) {
    console.log(JSON.stringify(data, null, 2));
    process.exit(1);
  }

  console.log('к переносу: ' + data.planned + ', применено: ' + data.applied);
  for (const item of (data.plan || [])) {
    console.log('  ' + item.username + ' ← ' + item.from + ' (' + item.fullName + '): ' + item.pointIds.length + ' точ.');
  }
  const unmatched = data.unmatched || [];
  console.log('без пары (назначить вручную): ' + unmatched.length);
  for (const item of unmatched) {
    console.log('  ' + item.username + ' — ' + (item.fullName || 'без ФИО'));
  }
  console.log('уже с точками: ' + (data.alreadyHavePoints || 0));
}

main().catch((error) => {
  console.error('ошибка: ' + (error && error.message ? error.message : error));
  process.exit(1);
});
