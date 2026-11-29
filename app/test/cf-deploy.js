/**
 * Сборочный скрипт для Cloudflare (scripts/cf-deploy.sh, scripts/patch-wrangler.mjs).
 * Запуск: node test/cf-deploy.js   (или npm run test:deploy)
 *
 * Проверяем без сети: подстановку database_id, идемпотентность и то, что при
 * отсутствии ключей сборка не падает, а просто публикует код воркера.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const PATCH = path.join(ROOT, 'scripts', 'patch-wrangler.mjs');
const DEPLOY = path.join(ROOT, 'scripts', 'cf-deploy.sh');

let passed = 0;
let failed = 0;

function ok(name, condition, extra) {
  if (condition) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra))); }
}

function tmpCopy(text) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrangler-')), 'wrangler.toml');
  fs.writeFileSync(file, text);
  return file;
}

const COMMENTED = [
  'name = "pos-kontrol-api-v2"',
  'main = "app/cloudflare/worker.js"',
  '',
  '[vars]',
  'JWT_SECRET = "secret"',
  '',
  '# ---------------------------------------------------------------------------',
  '# База D1.',
  '#',
  '# [[d1_databases]]',
  '# binding = "DB"',
  '# database_name = "poskontrol-v2"',
  '# database_id = "ВСТАВЬТЕ-ID-БАЗЫ"',
  '# ---------------------------------------------------------------------------',
  '',
  '[observability]',
  'enabled = true',
  ''
].join('\n');

const ACTIVE = [
  'name = "pos-kontrol-api-v2"',
  'main = "app/cloudflare/worker.js"',
  '',
  '[[d1_databases]]',
  'binding = "DB"',
  'database_name = "poskontrol-v2"',
  'database_id = "11111111-1111-1111-1111-111111111111"',
  ''
].join('\n');

const UUID = 'aaaabbbb-cccc-dddd-eeee-ffff00001111';

(function main() {
  console.log('\n=== Сборочный скрипт Cloudflare ===');

  console.log('\n1. Подстановка database_id');
  {
    const file = tmpCopy(COMMENTED);
    execFileSync(process.execPath, [PATCH, UUID, file], { stdio: 'pipe' });
    const text = fs.readFileSync(file, 'utf8');
    ok('блок D1 раскомментирован', /^\[\[d1_databases\]\]/m.test(text));
    ok('id подставлен', text.indexOf('database_id = "' + UUID + '"') !== -1);
    ok('имя базы на месте', /database_name = "poskontrol-v2"/.test(text));
    ok('binding = DB', /binding = "DB"/.test(text));
    ok('остальной конфиг цел', /name = "pos-kontrol-api-v2"/.test(text) && /enabled = true/.test(text));

    const parsed = require('node:child_process').execFileSync('node', ['-e', `
      const fs = require('fs');
      const text = fs.readFileSync(${JSON.stringify(file)}, 'utf8');
      const active = text.split('\\n').filter(l => !l.trim().startsWith('#')).join('\\n');
      console.log(active.includes('[[d1_databases]]') ? 'ok' : 'комментарий');
    `]).toString().trim();
    ok('блок не остался закомментированным', parsed === 'ok', parsed);
  }

  console.log('\n2. Повторный запуск ничего не ломает');
  {
    const file = tmpCopy(COMMENTED);
    execFileSync(process.execPath, [PATCH, UUID, file], { stdio: 'pipe' });
    execFileSync(process.execPath, [PATCH, '11111111-2222-3333-4444-555555555555', file], { stdio: 'pipe' });
    const text = fs.readFileSync(file, 'utf8');
    ok('id заменён на новый', text.indexOf('11111111-2222-3333-4444-555555555555') !== -1);
    ok('старого id нет', text.indexOf(UUID) === -1);
    ok('блок D1 ровно один', (text.match(/\[\[d1_databases\]\]/g) || []).length === 1);

    const active = tmpCopy(ACTIVE);
    execFileSync(process.execPath, [PATCH, UUID, active], { stdio: 'pipe' });
    const activeText = fs.readFileSync(active, 'utf8');
    ok('активный блок тоже обновляется', activeText.indexOf(UUID) !== -1);
    ok('старый id активного блока убран', activeText.indexOf('11111111-1111-1111-1111-111111111111') === -1);
  }

  console.log('\n3. Плохие данные');
  {
    let failedHard = false;
    try {
      execFileSync(process.execPath, [PATCH, 'не-uuid', tmpCopy(COMMENTED)], { stdio: 'pipe' });
    } catch (err) { failedHard = true; }
    ok('некорректный id отвергается', failedHard);

    const noBlock = tmpCopy('name = "x"\nmain = "y.js"\n');
    execFileSync(process.execPath, [PATCH, UUID, noBlock], { stdio: 'pipe' });
    ok('блока нет — добавляется в конец', fs.readFileSync(noBlock, 'utf8').indexOf('[[d1_databases]]') !== -1);
  }

  console.log('\n4. Сборка без ключей Cloudflare не падает');
  {
    const out = execFileSync('bash', [DEPLOY], {
      cwd: ROOT,
      stdio: 'pipe',
      env: Object.assign({}, process.env, { CF_DRY_RUN: '1', PATH: process.env.PATH }),
      timeout: 180000
    }).toString();
    ok('скрипт завершился успешно', true);
    ok('сообщает, что ключей нет', /Ключей Cloudflare нет/.test(out), out.slice(0, 80));
    ok('воркер всё равно собирается', /Total Upload/.test(out), out.slice(-120));
    ok('привязка JWT_SECRET видна', /JWT_SECRET/.test(out));
  }

  console.log('\n=== Итог: ' + passed + ' успешно, ' + failed + ' с ошибками ===');
  process.exit(failed ? 1 : 0);
})();
