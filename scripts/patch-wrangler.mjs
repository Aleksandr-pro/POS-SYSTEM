#!/usr/bin/env node
/**
 * Вписывает database_id базы D1 в корневой wrangler.toml.
 *
 * Использование: node scripts/patch-wrangler.mjs <database_id> [путь к wrangler.toml]
 *
 * Если блок [[d1_databases]] закомментирован (так он лежит в репозитории),
 * скрипт его раскомментирует и подставит id. Файл в CI одноразовый, поэтому
 * править его каждый прогон — нормально.
 */
import fs from 'node:fs';
import path from 'node:path';

const dbId = process.argv[2];
const file = process.argv[3] || 'wrangler.toml';

if (!dbId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dbId)) {
  console.error('Нужен корректный database_id (формат 8-4-4-4-12), получено: ' + dbId);
  process.exit(1);
}

const full = path.resolve(file);
let text = fs.readFileSync(full, 'utf8');

const activeBlock = [
  '[[d1_databases]]',
  'binding = "DB"',
  'database_name = "poskontrol-v2"',
  'database_id = "' + dbId + '"'
].join('\n');

if (/^\[\[d1_databases\]\]/m.test(text)) {
  // блок уже активен — меняем только id
  text = text.replace(/database_id\s*=\s*"[^"]*"/, 'database_id = "' + dbId + '"');
} else if (/^#\s*\[\[d1_databases\]\]/m.test(text)) {
  // блок закомментирован целиком — заменяем его на рабочий
  text = text.replace(
    /^#\s*\[\[d1_databases\]\][\s\S]*?^#\s*database_id\s*=\s*"[^"]*"\s*$/m,
    activeBlock
  );
} else {
  text += '\n' + activeBlock + '\n';
}

fs.writeFileSync(full, text);
console.log('wrangler.toml: привязка D1 → ' + dbId);
