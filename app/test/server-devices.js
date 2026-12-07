/**
 * Список устройств: администратор видит, у кого из сотрудников старая версия.
 *
 * Старые версии опрашивают сервер чаще и зря расходуют лимит базы, поэтому
 * такие устройства нужно находить и обновлять.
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
  const modPath = path.join(os.tmpdir(), 'pos-worker-devices-' + process.pid + '.mjs');
  fs.writeFileSync(modPath, src + '\nexport { noteDevice, handleDevices, ensureDevicesTable };\n');
  const { noteDevice, handleDevices } = await import('file://' + modPath);

  const sql = [];
  const stored = {};
  const env = {
    DB: {
      prepare(query) {
        sql.push(query);
        return {
          bind(...args) {
            return {
              run: async () => {
                const [id, username, role, version, platform, first, last] = args;
                stored[id] = { id, username, role, version, platform, first_seen: first, last_seen: last };
                return { success: true };
              },
              all: async () => ({ results: Object.values(stored) })
            };
          },
          all: async () => ({ results: Object.values(stored) }),
          run: async () => ({ success: true })
        };
      }
    }
  };

  await noteDevice(env, { username: 'owner', role: 'admin' }, 'dev-1', '3.6.15', 'Android');
  const insert = sql.find(q => q.indexOf('INSERT INTO devices') !== -1) || '';
  check('устройство записывается в таблицу devices', !!insert);
  check('повторная запись обновляет, а не дублирует', insert.indexOf('ON CONFLICT(id) DO UPDATE') !== -1);
  check('версия сохраняется', stored['dev-1'] && stored['dev-1'].version === '3.6.15');
  check('платформа сохраняется', stored['dev-1'] && stored['dev-1'].platform === 'Android');

  await noteDevice(env, { username: 'owner', role: 'admin' }, 'dev-1', '3.6.16', 'Android');
  check('версия обновляется при новой синхронизации', stored['dev-1'].version === '3.6.16');

  const noId = await noteDevice(env, { username: 'owner' }, '', '3.6.15', 'Android');
  check('без идентификатора устройства ничего не пишется', noId === false);

  const denied = await handleDevices(env, { role: 'seller' });
  check('продавцу список устройств недоступен', denied.status === 403);

  const allowed = await handleDevices(env, { role: 'admin' });
  const body = await allowed.json();
  check('админ получает список', body.ok === true && body.devices.length === 1, 'устройств: ' + body.devices.length);
  check('в списке есть версия и время', !!body.devices[0].version && body.devices[0].lastSeen > 0);

  console.log('\n=== Итог: ' + ok + ' успешно, ' + fail + ' с ошибками ===');
  if (fail) process.exit(1);
})();
