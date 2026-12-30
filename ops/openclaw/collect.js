const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process');
(async()=>{
const root=process.env.POLYNOMIAL_OPENCLAW_DIR;
if(!root)throw new Error('POLYNOMIAL_OPENCLAW_DIR is required');
let service='unknown';try{service=execFileSync('/usr/bin/systemctl',['--user','is-active','polynomial-home.service'],{encoding:'utf8',timeout:4000}).trim();}catch(e){service=String(e.stdout||'inactive').trim();}
let website=null;try{const r=await fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(3000)});if(r.ok){const h=await r.json();website={ok:h.ok===true,version:h.version};}}catch{}
const disk=fs.statfsSync('/');
let availableBytes=os.freemem();try{const match=fs.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+) kB/m);if(match)availableBytes=Number(match[1])*1024;}catch{}
const snapshot={at:new Date().toISOString(),hostname:os.hostname(),uptimeSeconds:Math.floor(os.uptime()),load:os.loadavg(),memory:{totalBytes:os.totalmem(),freeBytes:os.freemem(),availableBytes},disk:{totalBytes:disk.blocks*disk.bsize,availableBytes:disk.bavail*disk.bsize},websiteService:service,website,mode:'readonly'};
const file=path.join(root,'workspace/server-status.json');fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file+'.tmp',JSON.stringify(snapshot,null,2),{mode:0o600});fs.renameSync(file+'.tmp',file);
})().catch(e=>{console.error(e.message);process.exitCode=1;});
