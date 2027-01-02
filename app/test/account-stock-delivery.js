/* Regression: real Worker with local SQLite, never connects to production. */
const fs = require('node:fs'), path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const assert=require('node:assert/strict');
const {test}=require('node:test');
const source=fs.readFileSync(path.join(__dirname,'../cloudflare/worker.js'),'utf8');
let worker;
async function setup(t){
  if(!worker)worker=await import('data:text/javascript;base64,'+Buffer.from(source+'\nexport {handleSync,handleCreateUser,handleLogin,hashPassword};').toString('base64'));
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(fs.readFileSync(path.join(__dirname,'../cloudflare/schema.sql'),'utf8'));
  const env={JWT_SECRET:'local-test-only',DB:{prepare(sql){
    const make=(...args)=>({async first(){return db.prepare(sql).get(...args)||null;},async all(){return{results:db.prepare(sql).all(...args)};},async run(){return{success:true,meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}});
    return Object.assign(make(),{bind:make});},async batch(stmts){return Promise.all(stmts.map(s=>s.run()));}}};
  const admin={id:'a-test',role:'admin',fullName:'Test admin'},seller={id:'s-test',role:'seller',pointIds:['own']};
  const req=(body)=>new Request('https://test.invalid/api',{method:'POST',body:JSON.stringify(body)});
  const sync=async (body,actor=admin)=>(await worker.handleSync(req(body),env,actor)).json();
  const create=async(body)=>worker.handleCreateUser(req(body),env,admin);
  const login=async(username,password)=>worker.handleLogin(req({username,password}),env);
  return {db,env,sync,create,login,seller};
}
const newUser={username:'regression_seller',fullName:'Regression seller',role:'seller',pointIds:['own'],password:'test-only-82'};
test('generic push cannot create a passwordless account before authenticated creation',async t=>{
  const x=await setup(t);
  const pushed=await x.sync({mode:'push',changes:{users:[{...newUser,password:undefined,id:'local-temp',pass:'sha:fixture',updatedAt:Date.now()}]}});
  assert.deepEqual(pushed.rejected.users,['local-temp']);
  assert.equal(x.db.prepare("SELECT count(*) n FROM records WHERE collection='users'").get().n,0);
  const created=await x.create(newUser);assert.equal(created.status,200);
  assert.equal((await x.login(newUser.username,newUser.password)).status,200);
});
test('generic metadata push must preserve existing password even if null or stale',async t=>{
  const x=await setup(t);
  const r=await (await x.create(newUser)).json(), id=r.user.id;
  const p=x.db.prepare("SELECT data FROM records WHERE collection='users' AND id=?");
  const passwordBefore=JSON.parse(p.get(id).data).pass;
  for(const pass of [null,'pbkdf2$10000$stale$incorrect',undefined]){
    const row={...r.user,fullName:'Updated employee',pass,updatedAt:Date.now()+1000};
    await x.sync({mode:'push',changes:{users:[row]}});
    assert.equal(JSON.parse(p.get(id).data).pass,passwordBefore,'password may only change through real password endpoint');
    assert.equal((await x.login(newUser.username,newUser.password)).status,200);
  }
});
test('server pages through >200 equal-timestamp records incl seller-filtered rows and tombstones without advancing global cursor for partial pull',async t=>{
  const x=await setup(t);const at=Date.now()-5000;
  const put=x.db.prepare('INSERT INTO records(collection,id,data,updated_at,deleted_at) VALUES (?,?,?,?,?)');
  for(let i=0;i<255;i++){
    const id='000-other-'+String(i).padStart(5,'0');put.run('stock',id,JSON.stringify({id,pointId:'other',productId:id,qty:1,updatedAt:at}),at,null);
  }
  for(let i=0;i<207;i++){const id='own-'+String(i).padStart(5,'0');put.run('stock',id,JSON.stringify({id,pointId:'own',productId:id,qty:5,updatedAt:at}),at,null);}
  put.run('stock','zz-tomb',JSON.stringify({id:'zz-tomb',pointId:'own',productId:'old',updatedAt:at}),at,at);
  const since=at-1000;let next=null,got=[],deleted=[],count=0,res;
  do {
    res=await x.sync({since,only:['stock'],pullProtocol:2,pullPage:next},x.seller);count++;
    got.push(...(res.changes.stock||[]));deleted.push(...(res.deletions.stock||[]));
    assert.equal(res.cursor,since);
    assert.equal(res.pullProtocol,2,'server must advertise actual v2 response');
    next=res.nextPullPage;
    assert.ok(!res.hasMore||next,'pagination must move even if page has no authorized rows');
    assert.ok(count<8,'pagination cannot stall');
  }while(res.hasMore);
  assert.equal(got.length,207);assert.equal(new Set(got.map(q=>q.id)).size,207);assert.ok(got.every(q=>q.pointId==='own'));assert.deepEqual(deleted,['zz-tomb']);
});
test('simultaneous cloud creates never introduce duplicate username',async t=>{
 const x=await setup(t);
 const results=await Promise.all([x.create(newUser),x.create(newUser)]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 assert.equal(x.db.prepare("SELECT count(*) n FROM records WHERE collection='users'").get().n,1);
 assert.equal((await x.login(newUser.username,newUser.password)).status,200);
});
test('different IDs for same point/product merge atomically, not two distinct rows',async t=>{
 const x=await setup(t);const at=Date.now()-3000;
 const a={id:'local-admin',pointId:'own',productId:'same',baseQty:0,qty:4,updatedAt:at,history:[{at,delta:4,kind:'manual',note:'test quantity'}]};
 const b={id:'local-seller',pointId:'own',productId:'same',baseQty:0,qty:-1,updatedAt:at,history:[{at,delta:-1,kind:'sale',saleId:'test-sale'}]};
 const push=r=>x.sync({mode:'push',stockAliasProtocol:1,changes:{stock:[r]}});
 const [ra,rb]=await Promise.all([push(a),push(b)]);
 const rows=x.db.prepare("SELECT id,data FROM records WHERE collection='stock' AND deleted_at IS NULL").all();
 assert.equal(rows.length,1);const saved=JSON.parse(rows[0].data);assert.equal(saved.qty,3);assert.equal(saved.history.length,2);
 const alias=ra.stockAliases[a.id]||rb.stockAliases[b.id];assert.equal(alias,saved.id);
 const retried=await push(saved.id===a.id?b:a);assert.equal(retried.stockAliases[saved.id===a.id?b.id:a.id],saved.id);
 assert.equal(JSON.parse(x.db.prepare("SELECT data FROM records WHERE collection='stock'").get().data).qty,3);
});
test('missing configured server secret fails closed; no hardcoded password-hash fallback',async t=>{
 await setup(t);
 await assert.rejects(worker.hashPassword('fixture-only',{}),/JWT_SECRET/);
});
