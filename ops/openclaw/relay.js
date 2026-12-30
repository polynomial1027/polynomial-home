// Local provider relay: the Gateway receives a local credential, never the real provider key.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function createRelay({root,relayToken,key,model='deepseek-flash',fetcher=fetch}) {
const file=path.join(root,'relay-ledger.json');
const ledger=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{budget:{maxTokens:50000,usedTokens:0},calls:[]};
const save=()=>{fs.writeFileSync(file+'.tmp',JSON.stringify(ledger),{mode:0o600});fs.renameSync(file+'.tmp',file);};
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
save();
return http.createServer(async(req,res)=>{
 if(req.headers.authorization!==`Bearer ${relayToken}`)return json(res,401,{error:{message:'Unauthorized'}});
 if(req.method!=='POST'||req.url!=='/v1/chat/completions')return json(res,404,{error:{message:'Unsupported endpoint'}});
 let chunks=[],bytes=0;try{
  for await(const chunk of req){bytes+=chunk.length;if(bytes>200000)throw new Error('Model context exceeds framework limit');chunks.push(chunk);}
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));const streaming=input.stream===true;input.model=model;input.max_tokens=Math.min(2048,Math.max(1,Number(input.max_tokens)||1024));input.stream=false;if(!Array.isArray(input.tools)||!input.tools.length){delete input.tools;delete input.tool_choice;}for(const message of input.messages||[])if(message.role==='developer')message.role='system';delete input.stream_options;delete input.max_completion_tokens;delete input.parallel_tool_calls;delete input.reasoning_effort;input.thinking={type:'disabled'};
  if(!key)return json(res,503,{error:{message:'Provider is not configured'}});
  const reserved=Buffer.byteLength(JSON.stringify(input))+1024+input.max_tokens;
  if(ledger.budget.usedTokens+reserved>ledger.budget.maxTokens)return json(res,429,{error:{message:'OpenClaw test token budget reached; increase requires administrator action'}});
  const row={id:crypto.randomUUID(),at:new Date().toISOString(),reservedTokens:reserved,status:'reserved',requestSummary:{model:input.model,roles:(input.messages||[]).map(m=>m.role),toolCount:input.tools?.length||0,fields:Object.keys(input)}};ledger.calls.push(row);ledger.budget.usedTokens+=reserved;save();
  try{
   const upstream=await fetcher('https://api.deepseek.com/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(60000)});
   const result=await upstream.json();
   row.status=upstream.ok?'completed':'failed';row.providerStatus=upstream.status;
   if(!upstream.ok)row.error=String(result.error?.message||result.error||'Provider rejected request').replaceAll(key,'[redacted]').slice(0,500);
   const total=result.usage?.total_tokens;
   if(!upstream.ok&&[400,401,403,404,422].includes(upstream.status)){row.status='rejected';row.accountingBasis='validation-or-auth-rejection';ledger.budget.usedTokens-=reserved;}
   if(upstream.ok&&Number.isSafeInteger(total)&&total>=0){row.actualTokens=total;ledger.budget.usedTokens+=total-reserved;}
   row.finishedAt=new Date().toISOString();save();
   if(!upstream.ok)return json(res,upstream.status,{error:{message:`Provider HTTP ${upstream.status}`}});
   if(streaming){
    const message=result.choices?.[0]?.message||{};
    if(Array.isArray(message.tool_calls))message.tool_calls=message.tool_calls.map((tool,index)=>({...tool,index}));
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
    const base={id:result.id,object:'chat.completion.chunk',created:result.created,model:result.model};
    res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:message,finish_reason:null}]})+'\n\n');
    res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:result.choices?.[0]?.finish_reason||'stop'}],usage:result.usage})+'\n\n');
    res.end('data: [DONE]\n\n');
   }else json(res,200,result);
  }catch(error){row.status='failed';row.finishedAt=new Date().toISOString();save();throw error;}
 }catch(error){json(res,400,{error:{message:error.message}});}
});
}
if(require.main===module)createRelay({root:process.env.POLYNOMIAL_OPENCLAW_DIR,relayToken:process.env.OPENCLAW_RELAY_TOKEN,key:process.env.DEEPSEEK_API_KEY,model:process.env.DEEPSEEK_MODEL||'deepseek-flash'}).listen(18791,'127.0.0.1');
module.exports={createRelay};
