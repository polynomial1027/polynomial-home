const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const {createOpenClawApi}=require('../lib/openclaw-api');
const root=path.join(__dirname,'..');
test('OpenClaw API enforces administrator access and never sends secrets to status clients',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claw-api-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dir,'connection.json'),JSON.stringify({token:'private-test-token',version:'test',configured:true}));
 const api=createOpenClawApi({directory:dir,state:{},save(){},appendAudit(){},body:async r=>r.data,json:(r,status,data)=>Object.assign(r,{status,data}),requireUser(req,res,role){if(req.role!==role){res.status=req.role?403:401;return null;}return{id:'admin',role};},fetcher:async()=>new Response('ok',{status:200})});
 for(const role of [null,'member']){const res={};await api({role,method:'GET'},res,new URL('http://localhost/api/admin/openclaw/status'));assert.equal(res.status,role?403:401);}
 const res={};await api({role:'admin',method:'GET'},res,new URL('http://localhost/api/admin/openclaw/status'));assert.equal(res.status,200);assert.equal(res.data.running,true);assert.equal(JSON.stringify(res.data).includes('private-test-token'),false);
});
test('OpenClaw configuration denies host writes and keeps real provider credentials out of Gateway environment',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claw-config-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const run=spawnSync(process.execPath,[path.join(root,'ops/openclaw/configure.js'),'test'],{env:{...process.env,POLYNOMIAL_OPENCLAW_DIR:dir,POLYNOMIAL_OPENCLAW_UNIT_DIR:path.join(dir,'units')},encoding:'utf8'});assert.equal(run.status,0,run.stderr);
 const config=JSON.parse(fs.readFileSync(path.join(dir,'state/openclaw.json')));
 assert.equal(config.gateway.bind,'loopback');assert.equal(config.gateway.auth.mode,'token');assert.deepEqual(config.tools.gatewayPolicy.allow,['read']);assert.equal(config.tools.fs.workspaceOnly,true);assert.equal(config.tools.elevated.enabled,false);
 assert.equal(fs.readFileSync(path.join(dir,'service.env'),'utf8').includes('DEEPSEEK_API_KEY'),false);
 const original=JSON.parse(fs.readFileSync(path.join(dir,'connection.json'))).token;
 spawnSync(process.execPath,[path.join(root,'ops/openclaw/configure.js'),'test'],{env:{...process.env,POLYNOMIAL_OPENCLAW_DIR:dir,POLYNOMIAL_OPENCLAW_UNIT_DIR:path.join(dir,'units')}});
 assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'connection.json'))).token,original);
});
test('integration preserves unrelated edits and is idempotent',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claw-integrate-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.mkdirSync(path.join(dir,'public'));
 const server="// unrelated novel feature\nconst aiApi = createAiApi({});\n  if (await aiApi(req, res, url)) return;\n";
 fs.writeFileSync(path.join(dir,'server.js'),server);for(const name of ['app','index'])fs.writeFileSync(path.join(dir,`public/${name}.html`),'<body>unrelated existing content</body>');
 for(let i=0;i<2;i++){const run=spawnSync(process.execPath,[path.join(root,'ops/openclaw/integrate.js'),dir],{encoding:'utf8'});assert.equal(run.status,0,run.stderr);}
 const text=fs.readFileSync(path.join(dir,'server.js'),'utf8');assert.ok(text.includes('// unrelated novel feature'));assert.equal(text.match(/const openclawApi =/g).length,1);
 assert.ok(fs.readFileSync(path.join(dir,'public/app.html'),'utf8').includes('unrelated existing content'));
});
test('local relay preserves streaming protocol and settles actual tokens; exhaustion prevents provider calls',async t=>{
 const {createRelay}=require('../ops/openclaw/relay');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claw-relay-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));let calls=0;
 const server=createRelay({root:dir,key:'mock',relayToken:'local-test',fetcher:async(url,options)=>{calls++;assert.equal(JSON.parse(options.body).stream,false);return Response.json({id:'mock',model:'test',choices:[{index:0,message:{role:'assistant',content:'只读回答'},finish_reason:'stop'}],usage:{total_tokens:42}});}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const url=`http://127.0.0.1:${server.address().port}/v1/chat/completions`,options={method:'POST',headers:{Authorization:'Bearer local-test','Content-Type':'application/json'},body:JSON.stringify({stream:true,messages:[{role:'user',content:'服务器状态'}]})};
 const response=await fetch(url,options),text=await response.text();assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/event-stream/);assert.match(text,/只读回答/);assert.match(text,/\[DONE\]/);
 const file=path.join(dir,'relay-ledger.json');assert.equal(JSON.parse(fs.readFileSync(file)).budget.usedTokens,42);assert.equal(calls,1);
 // A fresh relay reads the persistent cap before issuing a request.
 const exhaustedDir=path.join(dir,'exhausted');fs.mkdirSync(exhaustedDir);fs.writeFileSync(path.join(exhaustedDir,'relay-ledger.json'),JSON.stringify({budget:{maxTokens:0,usedTokens:0},calls:[]}));
 const blocked=createRelay({root:exhaustedDir,key:'mock',relayToken:'local-test',fetcher:async()=>{throw new Error('must not call provider');}});await new Promise(resolve=>blocked.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>blocked.close(resolve)));const limited=await fetch(`http://127.0.0.1:${blocked.address().port}/v1/chat/completions`,options);assert.equal(limited.status,429);
});
test('relay keeps validation rejection audit without charging an unused reservation',async t=>{
 const {createRelay}=require('../ops/openclaw/relay');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claw-reject-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const server=createRelay({root:dir,key:'mock-secret',relayToken:'local-test',fetcher:async()=>Response.json({error:{message:'invalid stream_options'}},{status:400})});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const r=await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`,{method:'POST',headers:{Authorization:'Bearer local-test','Content-Type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'status'}],tools:[],stream_options:{include_usage:true},stream:true})});
 assert.equal(r.status,400);const ledger=JSON.parse(fs.readFileSync(path.join(dir,'relay-ledger.json')));assert.equal(ledger.budget.usedTokens,0);assert.equal(ledger.calls[0].status,'rejected');assert.equal(ledger.calls[0].providerStatus,400);assert.equal(ledger.calls[0].error,'invalid stream_options');
});
