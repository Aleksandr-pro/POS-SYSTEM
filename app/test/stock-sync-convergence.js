/* Two actual client runtimes + actual Worker/SQLite, isolated from production. */
const fs=require('node:fs'),path=require('node:path');
const {test}=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');const {JSDOM}=require('jsdom');
const source=fs.readFileSync(path.join(__dirname,'../cloudflare/worker.js'),'utf8');
const core=fs.readFileSync(path.join(__dirname,'../src/core.js'),'utf8');
const api=fs.readFileSync(path.join(__dirname,'../src/api.js'),'utf8');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('warehouse converges 10 + 5 - 2 = 13 after old missed pages, offline sales and retry',async t=>{
 const worker=await import('data:text/javascript;base64,'+Buffer.from(source+'\nexport {handleSync};').toString('base64'));
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(fs.readFileSync(path.join(__dirname,'../cloudflare/schema.sql'),'utf8'));
 const env={DB:{prepare(sql){const make=(...args)=>({async first(){return db.prepare(sql).get(...args)||null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return{success:true,meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}});return Object.assign(make(),{bind:make});},async batch(stmts){return Promise.all(stmts.map(s=>s.run()));}}};
 const baseTime=Date.now()-3600000;
 const row={id:'zz-shared',pointId:'own',productId:'sku',qty:10,baseQty:10,history:[],updatedAt:baseTime};
 const put=db.prepare("INSERT INTO records(collection,id,data,updated_at) VALUES('stock',?,?,?)");
 for(let i=0;i<251;i++){const id='000-'+String(i).padStart(4,'0');put.run(id,JSON.stringify({id,pointId:'other',productId:id,qty:0,baseQty:0,history:[],updatedAt:baseTime}),baseTime);}
 put.run(row.id,JSON.stringify(row),baseTime);
 const actorAdmin={id:'a',role:'admin',fullName:'Owner'},actorSeller={id:'s',role:'seller',fullName:'Seller',pointIds:['own']};
 function client(actor){
  const w=new JSDOM('',{url:'https://pos.test/',runScripts:'outside-only'}).window;t.after(()=>w.close());
  w.eval(core);w.DB={users:[],points:[{id:'own',name:'Shop',updatedAt:1}],products:[{id:'sku',name:'SKU',pointIds:['own'],updatedAt:1}],stock:[JSON.parse(JSON.stringify(row))],sales:[],settings:{}};
  w.saveDB=()=>{};w.toast=()=>{};
  const calls=[];
  w.fetch=async(url,opts)=>{
    const body=JSON.parse(opts.body);calls.push(body);
    return worker.handleSync(new Request('https://local.test/api/sync',{method:'POST',body:JSON.stringify(body)}),env,actor);
  };
  w.eval(api);w.POS_API.saveServerConfig({token:'fixture',autoSync:false,lastSync:Date.now()-1000});
  for(const col of ['stock','points','products'])w.POS_API.markVersions(col,w.DB[col]);
  return {w,calls};
 }
 const a=client(actorAdmin),b=client(actorSeller);
 a.w.eval("stockApply('own','sku',5,{kind:'supply',supplyId:'supply-test'})");
 b.w.eval("stockApply('own','sku',-2,{kind:'sale',saleId:'sale-test'})");
 const options={silent:true,push:true};
 await Promise.all([a.w.POS_API.syncNow(options),b.w.POS_API.syncNow(options)]);
 const serverRow=()=>JSON.parse(db.prepare("SELECT data FROM records WHERE collection='stock' AND id=?").get(row.id).data);
 assert.equal(serverRow().qty,13);
 const partial={silent:true,pull:true,only:['stock'],force:true};
 await Promise.all([a.w.POS_API.syncNow(partial),b.w.POS_API.syncNow(partial)]);
 await wait(900);
 const get=x=>x.w.DB.stock.find(r=>r.id===row.id);
 assert.equal(get(a).qty,13);assert.equal(get(b).qty,13);
 assert.equal(get(a).history.length,2);assert.equal(get(b).history.length,2);
 assert.ok(b.calls.some(c=>c.pullPage),'seller must progress through filtered pages');
 assert.equal(b.w.DB.stock.filter(r=>r.pointId==='other').length,0);
 await Promise.all([a.w.POS_API.syncNow(partial),b.w.POS_API.syncNow(partial)]);
 await wait(600);assert.equal(serverRow().qty,13);assert.equal(serverRow().history.length,2);
});
