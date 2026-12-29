// cd app && node test/sync-reliability.js
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/api.js'), 'utf8');

function setup(t, respond) {
  const { window: w } = new JSDOM('', { url: 'https://pos.test/', runScripts: 'outside-only' });
  t.after(() => w.close());
  w.DB = { settings: {}, sales: [{ id: 's1', updatedAt: 10, total: 500 }] };
  w.saveDB = () => {};
  w.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const text = respond(body, w);
    return { ok: true, text: async () => text };
  };
  w.eval(source);
  w.POS_API.saveServerConfig({ token: 'test', autoSync: false });
  return w;
}

function success(body) {
  return JSON.stringify({ ok: true, cursor: body.since, changes: {}, deletions: {},
    accepted: { sales: ['s1'] }, rejected: {}, written: 1, hasMore: false });
}

const push = { silent: true, push: true };

test('правка чека во время отправки уходит следующим запросом', async t => {
  const totals = [];
  const { POS_API: api } = setup(t, (body, w) => {
    totals.push(body.changes.sales[0].total);
    Object.assign(w.DB.sales[0], { updatedAt: 20, total: 700 });
    return success(body);
  });
  assert.equal((await api.syncNow(push)).pushed, 1);
  assert.equal(api.pendingCount(), 1);
  assert.equal((await api.syncNow(push)).pushed, 1);
  assert.deepEqual(totals, [500, 700]);
  assert.equal(api.pendingCount(), 0);
});

test('первая отправка не пропускает историю при следующем чтении', async t => {
  const cursors = [];
  const { POS_API: api } = setup(t, body => {
    cursors.push(body.since);
    return success(body);
  });
  await api.syncNow(push);
  await api.syncNow({ silent: true, pull: true });
  assert.deepEqual(cursors, [0, 0]);
});

for (const bad of [
  '<html>offline</html>', '{"ok":false}', '{"ok":true}',
  '{"ok":true,"cursor":10,"accepted":{},"changes":{"sales":{}},"deletions":{}}'
]) {
  test('очередь сохраняется после ответа ' + bad, async t => {
    let attempts = 0;
    const { POS_API: api } = setup(t, body => ++attempts === 1 ? bad : success(body));
    api.markDeleted('expenses', 'e1');
    assert.ok((await api.syncNow(push)).error);
    assert.equal(api.pendingCount(), 2);
    assert.equal((await api.syncNow(push)).pushed, 1);
    assert.equal(api.pendingCount(), 0);
  });
}

test('замена фото другим того же размера отправляет новый снимок', async t => {
  const links = [];
  let uploads = 0;
  const w = setup(t, body => {
    if (body.data) return JSON.stringify({ url: '/api/photos/' + (++uploads) });
    links.push(body.changes.sales[0].receipt);
    return success(body);
  });
  for (const [index, char] of ['A', 'B'].entries()) {
    Object.assign(w.DB.sales[0], { updatedAt: 20 + index,
      receipt: 'data:image/jpeg;base64,' + char.repeat(41000) });
    await w.POS_API.syncNow(push);
  }
  assert.deepEqual(links, ['/api/photos/1', '/api/photos/2']);
});

test('таймаут действует до получения всего ответа', async t => {
  const w = setup(t);
  w.fetch = async (url, opts) => ({
    ok: true,
    text: () => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new w.DOMException('', 'AbortError')));
      w.setTimeout(() => resolve('{}'), 150);
    })
  });
  await assert.rejects(w.POS_API.apiRequest('/api/health', { baseUrl: 'https://test.invalid', timeout: 10 }), /вовремя/);
});
