const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{parseEnv}=require('node:util');
const root=process.env.POLYNOMIAL_OPENCLAW_DIR||path.join(os.homedir(),'.local/share/polynomial-openclaw');
const version=process.argv[2]||'2026.12.24';
fs.mkdirSync(root,{recursive:true,mode:0o700});fs.chmodSync(root,0o700);
const nodeBinary=path.join(root,'node/bin/node');
for(const d of ['state','workspace','runtime'])fs.mkdirSync(path.join(root,d),{recursive:true,mode:0o700});
const connectionFile=path.join(root,'connection.json');
const connection=fs.existsSync(connectionFile)?JSON.parse(fs.readFileSync(connectionFile,'utf8')):{token:crypto.randomBytes(32).toString('hex'),relayToken:crypto.randomBytes(32).toString('hex'),version};
let provider={};try{provider=parseEnv(fs.readFileSync('/etc/polynomial-server.env','utf8'));}catch{}
connection.configured=Boolean(provider.DEEPSEEK_API_KEY);connection.version=version;
const write=(name,value)=>fs.writeFileSync(path.join(root,name),typeof value==='string'?value:JSON.stringify(value,null,2),{mode:0o600});
write('connection.json',connection);
write('service.env',`POLYNOMIAL_OPENCLAW_DIR=${root}\nOPENCLAW_STATE_DIR=${root}/state\nOPENCLAW_CONFIG_PATH=${root}/state/openclaw.json\nOPENCLAW_GATEWAY_TOKEN=${connection.token}\nOPENCLAW_RELAY_TOKEN=${connection.relayToken}\nNODE_OPTIONS=--max-old-space-size=768\n`);
write('relay.env',`DEEPSEEK_MODEL=${JSON.stringify(provider.DEEPSEEK_MODEL||'deepseek-flash')}\nDEEPSEEK_API_KEY=${JSON.stringify(provider.DEEPSEEK_API_KEY||'')}\n`);
const config={
 gateway:{resources:{profile:'lean',memoryBudgetMiB:1024},mode:'local',bind:'loopback',port:18789,auth:{mode:'token',token:'${OPENCLAW_GATEWAY_TOKEN}'},tailscale:{mode:'off'},http:{endpoints:{chatCompletions:{enabled:true}}},controlUi:{enabled:true}},
 agents:{entries:{main:{name:'Polynomial Server Manager'}},defaults:{workspace:path.join(root,'workspace'),model:{primary:'polynomial/deepseek-flash'},compaction:{idle:false,memoryFlush:{enabled:false}}}},
 tools:{allow:['read'],gatewayPolicy:{allow:['read']},fs:{workspaceOnly:true},elevated:{enabled:false}},
 models:{providers:{polynomial:{baseUrl:'http://127.0.0.1:18791/v1',apiKey:'${OPENCLAW_RELAY_TOKEN}',api:'openai-completions',models:[{id:'deepseek-flash',name:'Polynomial DeepSeek',contextWindow:32000,maxTokens:2048}]}}}
};
if(!fs.existsSync(path.join(root,'state/openclaw.json')))write('state/openclaw.json',config);
write('workspace/AGENTS.md','# Polynomial server manager\n你是服务器只读管家。使用 server-status.json 的真实快照回答，说明采集时间。只读工具只用于本工作目录。禁止声称执行重启、删除、升级、权限或网络变更；这些动作尚未接入。遇到变更请求仅提出建议和待确认的操作，不尝试执行。定时采集由宿主机程序完成，不需要模型后台巡检。\n');
const unitDir=process.env.POLYNOMIAL_OPENCLAW_UNIT_DIR||path.join(os.homedir(),'.config/systemd/user');fs.mkdirSync(unitDir,{recursive:true});
const common=`[Unit]\nAfter=network-online.target\n[Service]\nType=simple\nWorkingDirectory=${root}\nEnvironmentFile=${root}/service.env\nNoNewPrivileges=yes\nProtectSystem=strict\nProtectHome=read-only\nReadWritePaths=${root}\nPrivateTmp=yes\nUMask=0077\nMemoryMax=1536M\nCPUQuota=100%\nRestart=on-failure\nRestartSec=5\n`;
fs.writeFileSync(path.join(unitDir,'polynomial-openclaw-relay.service'),common+`MemoryMax=256M\nEnvironmentFile=${root}/relay.env\nExecStart=${nodeBinary} ${root}/relay.js\n[Install]\nWantedBy=default.target\n`,{mode:0o600});
fs.writeFileSync(path.join(unitDir,'polynomial-openclaw.service'),common+`ExecStart=${nodeBinary} ${root}/runtime/node_modules/openclaw/openclaw.mjs gateway run --bind loopback --port 18789\n[Install]\nWantedBy=default.target\n`,{mode:0o600});
fs.writeFileSync(path.join(unitDir,'polynomial-openclaw-snapshot.service'),`[Unit]\nDescription=Collect readonly server snapshot\n[Service]\nType=oneshot\nEnvironment=POLYNOMIAL_OPENCLAW_DIR=${root}\nExecStart=${nodeBinary} ${root}/collect.js\nNoNewPrivileges=yes\nUMask=0077\n`,{mode:0o600});
fs.writeFileSync(path.join(unitDir,'polynomial-openclaw-snapshot.timer'),'[Unit]\nDescription=Refresh readonly OpenClaw snapshot\n[Timer]\nOnBootSec=10\nOnUnitActiveSec=60\n[Install]\nWantedBy=timers.target\n',{mode:0o600});
console.log(JSON.stringify({root,version,configured:connection.configured,mode:'readonly'}));
