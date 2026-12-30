// Add only our hooks to existing files; preserve unrelated uncommitted work.
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(process.argv[2]||process.cwd());
const plans=[];
for(const name of ['server.js','public/app.html','public/index.html']){
 const file=path.join(root,name),before=fs.readFileSync(file,'utf8');let after=before;
 if(name==='server.js'){
  if(!after.includes('const openclawApi =')){
   if(!after.includes('const aiApi = createAiApi(')||!after.includes('  if (await aiApi(req, res, url)) return;'))throw new Error('Server integration anchors missing');
   after=after.replace('const aiApi = createAiApi(',"const openclawApi = require('./lib/openclaw-api').createOpenClawApi({requireUser,body,json,appendAudit,state,save});\nconst aiApi = createAiApi(");
   after=after.replace('  if (await aiApi(req, res, url)) return;','  if (await openclawApi(req, res, url)) return;\n  if (await aiApi(req, res, url)) return;');
  }
 }else if(!after.includes('/assets/openclaw-entry.js')){
  if(!after.includes('</body>'))throw new Error('HTML closing tag missing');
  after=after.replace('</body>','<script src="/assets/openclaw-entry.js"></script>\n</body>');
 }
 plans.push({file,before,after});
}
const backup=path.join(root,'.openclaw-integration-backup-'+Date.now());fs.mkdirSync(backup,{mode:0o700});
for(const p of plans){const name=path.relative(root,p.file);fs.mkdirSync(path.dirname(path.join(backup,name)),{recursive:true});fs.writeFileSync(path.join(backup,name),p.before,{mode:0o600});if(p.before!==p.after)fs.writeFileSync(p.file,p.after);}
console.log(JSON.stringify({integrated:true,backup}));
