/* Actual Worker /api/sync on local SQLite, with two concurrent reads of the same stock row. */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '../cloudflare/worker.js'), 'utf8');
  const { handleSync, sellerStockScope, scopeRecordsForActor } = await import('data:text/javascript;base64,' + Buffer.from(src + '\nexport { handleSync, sellerStockScope, scopeRecordsForActor };').toString('base64'));
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(__dirname, '../cloudflare/schema.sql'), 'utf8'));
  let race = false, arrivals = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const env = { DB: { prepare(sql) {
    const make = (...args) => ({
      async first() {
        const result = db.prepare(sql).get(...args);
        if (race && /SELECT\s+data,\s*updated_at(?:,\s*deleted_at)?\s+FROM records WHERE collection='stock' AND id=\?/i.test(sql) && arrivals < 2) {
          arrivals++; if (arrivals === 2) release(); await gate;
        }
        return result || null;
      }, async all() { return { results: db.prepare(sql).all(...args) }; },
      async run() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; }
    });
    return Object.assign(make(), { bind: make });
  }, async batch(stmts) { const result = []; for (const s of stmts) result.push(await s.run()); return result; } } };
  const actor = { id: 'admin-test', role: 'admin', fullName: 'Test' };
  const t = Date.now() - 10000;
  const row = { id: 'stock1', pointId: 'point1', productId: 'sku1', qty: 10, baseQty: 10, history: [], updatedAt: t };
  function change(saleId, qty, at) { return { ...row, qty: 10-qty, updatedAt: at, history: [{ saleId, productId: 'sku1', kind: 'sale', delta: -qty, at, qtyAfter: 10-qty }] }; }
  async function push(stock) {
    const request = new Request('https://test.invalid/api/sync', { method: 'POST', body: JSON.stringify({ mode: 'push', changes: { stock: [stock] } }) });
    const response = await handleSync(request, env, actor); assert.equal(response.status, 200); return response.json();
  }
  const read = () => JSON.parse(db.prepare("SELECT data FROM records WHERE collection='stock' AND id='stock1'").get().data);
  await push(row); race = true;
  const a = change('sale-a', 2, t+1), b = change('sale-b', 3, t+2);
  const [ra,rb] = await Promise.all([push(a),push(b)]);
  assert.equal(arrivals,2,'test must force two concurrent reads');
  assert.deepEqual(ra.accepted.stock,['stock1']); assert.deepEqual(rb.accepted.stock,['stock1']);
  assert.equal(read().qty,5,'after two simultaneous sales, exactly 5 remain');
  assert.equal(read().history.length,2,'both sale movements remain');
  await Promise.all([push(a),push(b)]); assert.equal(read().qty,5,'retry does not double deduct');
  assert.equal(read().history.length,2);
  // Новый чек с телефона с отстающими часами: время продажи остаётся
  // прежним, но сервер обязан отдать его в следующей синхронизации.
  const oldTime = Date.now() - 3600000;
  const sale = { id:'sale-late', pointId:'point1', userId:'seller-test', total:3000, createdAt:oldTime, updatedAt:oldTime };
  const request = body => new Request('https://test.invalid/api/sync',{method:'POST',body:JSON.stringify(body)});
  await handleSync(request({mode:'push', changes:{sales:[sale]}}),env,actor);
  const pulled = await (await handleSync(request({since:Date.now()-1000, only:['sales'], changes:{}}),env,actor)).json();
  assert.equal((pulled.changes.sales||[])[0]?.id,'sale-late','чек с отстающими часами попадает в инкрементальную загрузку');
  assert.equal(pulled.changes.sales[0].createdAt,oldTime,'время продажи не переписано');
  // После большого каталога товар с реальным остатком всё равно должен быть
  // виден продавцу на его точке, даже если у товара потерялась привязка.
  const put = db.prepare("INSERT INTO records (collection,id,data,updated_at) VALUES ('stock',?,?,?)");
  for (let i=0;i<2002;i++) put.run('000-other-'+String(i).padStart(5,'0'), JSON.stringify({productId:'other'+i,pointId:'other-point'}),t);
  put.run('zzz-own', JSON.stringify({productId:'sku-late',pointId:'point1',qty:3}),t);
  const seller = {id:'seller-test',role:'seller',pointIds:['point1']};
  const scope = await sellerStockScope(env,seller);
  const visible = scopeRecordsForActor(seller,'products',[{id:'sku-late',pointIds:['other-point']},{id:'other0',pointIds:['other-point']}],scope);
  assert.deepEqual(visible.map(p=>p.id),['sku-late'],'товар на своей точке не пропадает после 2000 строк, чужая точка не видна');
  console.log('6 scenarios passed: both sales, balance, idempotent retry, journal length, full product scope, delayed receipt');
})().catch(e => {console.error(e.message); process.exitCode=1});
