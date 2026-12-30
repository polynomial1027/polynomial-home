const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{parseEnv}=require('node:util'),{spawnSync}=require('node:child_process');
const root=process.env.POLYNOMIAL_OPENCLAW_DIR||path.join(os.homedir(),'.local/share/polynomial-openclaw');
const env={...process.env,...parseEnv(fs.readFileSync(path.join(root,'service.env'),'utf8'))};
const child=spawnSync(process.execPath,[path.join(root,'runtime/node_modules/openclaw/openclaw.mjs'),'config','validate'],{env,stdio:'inherit'});process.exitCode=child.status??1;
