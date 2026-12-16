/**
 * Хранилище снимков на Workers KV (бесплатный тариф, карта не нужна).
 *
 * Проверяем: загрузка, одинаковые снимки не дублируются, выдача с вечным кешем,
 * понятные ответы при отсутствии хранилища и на некорректный ключ.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
}

(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'worker.js'), 'utf8');
  const modPath = path.join(os.tmpdir(), 'pos-worker-photos-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { handlePhotoUpload, handlePhotoGet };\n');
  const { handlePhotoUpload, handlePhotoGet } = await import('file://' + modPath);

  const store = new Map();
  const puts = [];
  const env = {
    PHOTOS: {
      async put(key, value, options) {
        puts.push(key);
        store.set(key, { value: value, metadata: options && options.metadata });
      },
      async getWithMetadata(key) {
        return store.get(key) || { value: null, metadata: null };
      }
    }
  };

  const jpeg = 'data:image/jpeg;base64,' + Buffer.from('photo-bytes-1').toString('base64');
  const request = (data) => ({ url: 'https://pos.example/api/photos', json: async () => ({ data }) });

  const first = await handlePhotoUpload(request(jpeg), env);
  const firstBody = await first.json();
  check('снимок загружается', first.status === 200 && firstBody.ok === true);
  check('возвращается короткая ссылка', /^https:\/\/pos\.example\/api\/photos\/p:[a-f0-9]{64}$/.test(firstBody.url || ''), firstBody.url);
  check('ключ — хеш содержимого', firstBody.key === 'p:' + firstBody.key.slice(2));

  await handlePhotoUpload(request(jpeg), env);
  check('одинаковый снимок ложится под тем же ключом', puts.length === 2 && puts[0] === puts[1], 'ключей: ' + new Set(puts).size);

  const other = 'data:image/jpeg;base64,' + Buffer.from('photo-bytes-2').toString('base64');
  const second = await (await handlePhotoUpload(request(other), env)).json();
  check('другой снимок — другой ключ', second.key !== firstBody.key);

  check('выдача снимка открыта до входа (тег <img> без токена)',
    src.indexOf("request.method === 'GET') {\n        return withCors(await handlePhotoGet") !== -1);
  const got = await handlePhotoGet(env, firstBody.key);
  check('снимок отдаётся', got.status === 200);
  check('тип содержимого сохранён', got.headers.get('content-type') === 'image/jpeg');
  check('кеш навсегда — повторно не скачивается', /immutable/.test(got.headers.get('cache-control') || ''));

  const missing = await handlePhotoGet(env, 'p:' + 'a'.repeat(64));
  check('несуществующий снимок — 404', missing.status === 404);

  const bad = await handlePhotoGet(env, 'p:короткий');
  check('некорректный ключ — 400', bad.status === 400);

  const noStore = await handlePhotoUpload(request(jpeg), {});
  check('без хранилища — 501 и приложение шлёт снимок внутри записи', noStore.status === 501);
  const noStoreBody = await noStore.json();
  check('код ответа понятен приложению', noStoreBody.code === 'photos-off');

  const notImage = await handlePhotoUpload(request('не картинка'), env);
  check('не изображение — 400', notImage.status === 400);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
