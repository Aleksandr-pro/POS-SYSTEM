/* Actual built UI: admin creates a shared account, a clean second device logs in.
 * All network requests are intercepted and sent to a local Worker/SQLite fixture.
 */
const fs=require('node:fs'),path=require('node:path');
const {test}=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {JSDOM,VirtualConsole}=require('jsdom');
const html=fs.readFileSync(path.join(__dirname,'../dist/index.html'),'utf8');
const source=fs.readFileSync(path.join(__dirname,'../cloudflare/worker.js'),'utf8');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('user modal waits for server and newly created user enters from a clean device',async t=>{
 const worker=await import('data:text/javascript;base64,'+Buffer.from(source+'\nexport {handleSync,handleCreateUser,handleLogin};').toString('base64'));
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(fs.readFileSync(path.join(__dirname,'../cloudflare/schema.sql'),'utf8'));
 const env={JWT_SECRET:'test-fixture-only',DB:{prepare(sql){const make=(...args)=>({async first(){return db.prepare(sql).get(...args)||null;},async all(){return{results:db.prepare(sql).all(...args)};},async run(){return{success:true,meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}});return Object.assign(make(),{bind:make});},async batch(stmts){return Promise.all(stmts.map(s=>s.run()));}}};
 const admin={id:'admin-view',username:'owner',fullName:'Test owner',role:'admin',createdAt:1,updatedAt:1,pointIds:[]};
 const fixture={version:1,users:[admin],points:[{id:'p1',name:'Test shop',updatedAt:1}],products:[],categories:[],stock:[],sales:[],expenses:[],time:[],supplies:[],stockChecks:[],saleChanges:[],settings:{companyName:'Test'},session:{userId:admin.id,at:Date.now()}};
 const requests=[];
 let releaseCreate;
 const gate=new Promise(resolve=>releaseCreate=resolve);
 function windowFor(seed,session){
  const v=new VirtualConsole();
  const dom=new JSDOM(html,{url:'https://pos.test/#/'+(session?'points':'login'),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:v,beforeParse(w){
   if(seed)w.localStorage.setItem('poskontrol_db_v1',JSON.stringify(seed));
   if(session)w.localStorage.setItem('poskontrol_server',JSON.stringify({url:'https://pos.test',token:'fixture-admin',autoSync:false,lastSync:0}));
   w.matchMedia=()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}});
   w.fetch=async(url,opts)=>{
     const u=new URL(String(url),'https://pos.test');const body=opts&&opts.body?JSON.parse(opts.body):{};
     requests.push({path:u.pathname,body});
     const req=new Request('https://test.invalid'+u.pathname,{method:'POST',body:JSON.stringify(body)});
     if(u.pathname==='/api/users'){await gate;return worker.handleCreateUser(req,env,admin);}
     if(u.pathname==='/api/login')return worker.handleLogin(req,env);
     if(u.pathname==='/api/sync'){
       // tests deliberately don't allow the clean device to write any fixtures.
       const accepted={};Object.keys(body.changes||{}).forEach(k=>accepted[k]=body.changes[k].map(x=>x.id));
       return new Response(JSON.stringify({ok:true,cursor:body.since||0,accepted,rejected:{},changes:{},deletions:{},hasMore:false,written:0}));
     }
     return new Response(JSON.stringify({ok:true}));
   };
  }});t.after(()=>dom.window.close());return dom.window;
 }
 const w=windowFor(fixture,true);await wait(500);
 const tab=w.document.querySelector('[data-tab="users"]');assert.ok(tab,'admin points screen visible');tab.click();
 const add=w.document.querySelector('#addUser');assert.ok(add);add.click();
 for(const [id,value] of Object.entries({usName:'Fixture employee',usLogin:'fixture_new',usPass:'test-only-924',usRole:'seller'})){
   const field=w.document.getElementById(id);assert.ok(field,id);field.value=value;
 }
 w.document.querySelector('#usPoints input[type=checkbox]').checked=true;
 w.document.getElementById('usSave').click();await wait(60);
 assert.equal(w.eval("DB.users.some(u=>u.username==='fixture_new')"),false,'no local success before confirmation');
 assert.ok(w.document.getElementById('usSave').disabled);
 releaseCreate();await wait(250);
 const id=w.eval("DB.users.find(u=>u.username==='fixture_new').id");
 assert.ok(id);assert.equal(db.prepare("SELECT count(*) n FROM records WHERE collection='users' AND id=?").get(id).n,1);
 const fresh=windowFor(null,false);await wait(400);
 const logged=await fresh.eval("POS_API.serverLogin('fixture_new','test-only-924')");
 assert.equal(logged.id,id);assert.deepEqual(Array.from(logged.pointIds),['p1']);assert.equal(fresh.eval("DB.session.userId"),id);
 assert.ok(requests.some(x=>x.path==='/api/users'));
});
