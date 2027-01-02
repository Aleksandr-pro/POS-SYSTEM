const fs=require('node:fs'),path=require('node:path');
const {test}=require('node:test'),assert=require('node:assert/strict');
const {JSDOM}=require('jsdom');
const src=fs.readFileSync(path.join(__dirname,'../src/api.js'),'utf8');
const core=fs.readFileSync(path.join(__dirname,'../src/core.js'),'utf8');
function setup(t,respond){
 const w=new JSDOM('',{url:'https://pos.test/',runScripts:'outside-only'}).window;t.after(()=>w.close());
 w.eval(core); w.DB={users:[],points:[],products:[],stock:[],sales:[],settings:{}};
 w.saveDB=()=>{};w.toast=()=>{};w.matchMedia=()=>({matches:false});
 w.fetch=async(url,opts)=>{let body=opts&&opts.body?JSON.parse(opts.body):{};let res=await respond(String(url),body,w);return {ok:res.status===undefined||res.status<400,status:res.status||200,text:async()=>JSON.stringify(res.result||res)};};
 w.eval(src);return w;
}
const success=(body,changes={},extra={})=>({ok:true,cursor:body.since,changes,deletions:{},accepted:{},rejected:{},written:0,hasMore:false,...extra});
test('shared account fails clearly without cloud session and never creates local phantom',async t=>{
 const w=setup(t,()=>{throw Error('should never request');});
 await assert.rejects(async()=>w.POS_API.createSharedUser({username:'test_new',fullName:'Test',password:'test-only-82',role:'seller'}),/войдите|Войдите|сервер/i);
 assert.equal(w.DB.users.length,0);
});
test('cloud creation first, only confirmed server id is saved locally',async t=>{
 const w=setup(t,(url,b,w)=>{
   assert.ok(url.endsWith('/api/users'));assert.equal(w.DB.users.length,0);
   return {ok:true,user:{id:'real-server-id',username:b.username,fullName:b.fullName,role:'seller',pointIds:[],updatedAt:100}};
 });
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false});
 const r=await w.POS_API.createSharedUser({username:'test_new',fullName:'Test',password:'test-only-82',role:'seller'});
 assert.equal(r.user.id,'real-server-id');assert.equal(w.DB.users.length,1);
 assert.equal(w.DB.users[0].id,'real-server-id');assert.equal(w.POS_API.pendingCount(),0);
});
test('partial stock sync continues with precise page and never changes global cursor, including after a retry',async t=>{
 let calls=[];
 const w=setup(t,(url,b)=>{
   calls.push(b);
   if(!b.pullPage)return success(b,{stock:[{id:'row1',updatedAt:10}]},{pullProtocol:2,pullCursor:10,hasMore:true,nextPullPage:{after:10,collection:'stock',id:'row1'}});
   return success(b,{stock:[{id:'row2',updatedAt:10}]},{pullProtocol:2,pullCursor:10,nextPullPage:null});
 });
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false,lastSync:5});
 await w.POS_API.syncNow({silent:true,only:['stock'],pull:true,force:true});
 await new Promise(resolve=>setTimeout(resolve,650));
 assert.equal(calls.length,2,'continuation scheduled even when global cursor is unchanged');
 assert.equal(calls[1].pullPage.id,'row1');
 assert.deepEqual(w.DB.stock.map(r=>r.id).sort(),['row1','row2']);
 assert.equal(w.POS_API.serverConfig().lastSync,5);
});
test('unacknowledged deletion stays queued',async t=>{
 const w=setup(t,(url,b)=>success(b));
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false});
 w.POS_API.markDeleted('expenses','missing-ack');
 await w.POS_API.syncNow({silent:true,push:true});
 assert.equal(w.POS_API.pendingCount(),1);
});
test('bulk stock sends no more than 300 records per request, leaves unsent tail queued',async t=>{
 const lengths=[];const w=setup(t,(url,b)=>{
    lengths.push(b.changes.stock.length);
    return success(b,{}, {accepted:{stock:b.changes.stock.map(r=>r.id)}});
 });
 w.DB.stock=Array.from({length:305},(_,i)=>({id:'s'+i,updatedAt:1,qty:1}));
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false});
 await w.POS_API.syncNow({silent:true,push:true});
 assert.equal(w.POS_API.pendingCount(),5);
 await new Promise(r=>setTimeout(r,1450));
 assert.deepEqual(lengths,[300,5]);assert.equal(w.POS_API.pendingCount(),0);
});
test('active warehouse polls stock version and pulls only warehouse when KV catalog is unchanged',async t=>{
 let version=1, pulls=[];
 const w=setup(t,(url,b)=>{
   if(url.includes('/api/catalog-version'))return {ok:true,v:'same'};
   if(url.includes('/api/ping'))return {ok:true,collections:{stock:{v:version,d:0}}};
   pulls.push(b.only||[]);
   return success(b,{}, {pullProtocol:2,pullCursor:b.since,nextPullPage:null,collections:{stock:{v:version,d:0}}});
 });
 Object.defineProperty(w.document,'visibilityState',{value:'visible'});
 w.location.hash='#/stock';
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false});
 w.POS_API.startCatalogWatch(200);
 await new Promise(r=>setTimeout(r,300));
 version=2;
 await new Promise(r=>setTimeout(r,450));
 assert.ok(pulls.some(p=>p.length===2&&p.includes('stock')&&p.includes('supplies')));
 assert.equal(w.POS_API.serverConfig().catalogVer.stock.v,2);
});
test('alias response preserves a new unsent movement and removes only temporary local ID',async t=>{
 const at=1000;
 const w=setup(t,(url,b,w)=>{
  const sent=b.changes.stock[0];
  assert.equal(sent.id,'local-seller');
  // Seller made another sale before the first response came.
  w.DB.stock[0]={...w.DB.stock[0],qty:-2,updatedAt:at+10,history:[
    {at:at+10,delta:-1,kind:'sale',saleId:'s2'},{at,delta:-1,kind:'sale',saleId:'s1'}]};
  return success(b,{stock:[{id:'server-row',pointId:'own',productId:'sku',baseQty:0,qty:3,updatedAt:at+1,
    history:[{at,delta:4,kind:'manual',note:'fixture'},{at,delta:-1,kind:'sale',saleId:'s1'}]}]},
    {accepted:{stock:['local-seller']},stockAliases:{'local-seller':'server-row'}});
 });
 w.eval(core);w.saveDB=()=>{};
 w.DB={settings:{},stock:[{id:'local-seller',pointId:'own',productId:'sku',baseQty:0,qty:-1,updatedAt:at,history:[{at,delta:-1,kind:'sale',saleId:'s1'}]}],products:[],points:[],users:[]};
 w.POS_API.saveServerConfig({token:'fixture',autoSync:false});
 await w.POS_API.syncNow({silent:true,push:true});
 assert.equal(w.DB.stock.length,1);assert.equal(w.DB.stock[0].id,'server-row');
 assert.equal(w.DB.stock[0].qty,2);assert.equal(w.DB.stock[0].history.length,3);
 assert.equal(w.POS_API.pendingCount(),1,'second unsent movement remains queued');
});
test('duplicate warehouse preview returns union of journals without changing original records',t=>{
 const w=setup(t,()=>{throw Error('no network');});w.eval(core);w.saveDB=()=>{};
 w.DB={users:[],points:[{id:'own',name:'Test point'}],products:[{id:'sku',name:'Test product'}],sales:[],stock:[
  {id:'old-a',pointId:'own',productId:'sku',baseQty:0,qty:4,history:[{at:1000,delta:4,kind:'manual'}]},
  {id:'old-b',pointId:'own',productId:'sku',baseQty:0,qty:-1,history:[{at:2000,delta:-1,kind:'sale',saleId:'sale'}]}]};
 const before=JSON.stringify(w.DB.stock),report=w.eval("stockDuplicatePairs('own')");
 assert.equal(report[0].previewQty,3);
 assert.equal(w.eval("stockRepair({pointId:'own'},{}).error").length>0,true);
 assert.equal(JSON.stringify(w.DB.stock),before);
});
