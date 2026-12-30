(() => {
 const $=s=>document.querySelector(s);let busy=false;
 async function api(route,data){const r=await fetch('/api/admin/openclaw/'+route,{method:data?'POST':'GET',cache:'no-store',headers:{'Content-Type':'application/json'},...(data?{body:JSON.stringify(data)}:{})});const v=await r.json();if(!r.ok)throw new Error(v.error||'服务暂不可用');return v;}
 async function refresh(){try{const s=await api('status');$('#status').textContent=!s.installed?'基础服务尚未安装':!s.running?'OpenClaw 正在启动或暂未运行':!s.configured?'OpenClaw 已运行，模型接口待配置':`OpenClaw ${s.version} 已连接`;
 const p=s.snapshot;$('#snapshot').textContent=JSON.stringify(p,null,2);$('#snapshotTime').textContent=p?'采集时间：'+new Date(p.at).toLocaleString():'';
 const gb=n=>(n/1024**3).toFixed(1)+' GB';$('#summary').textContent=p?`主页服务：${p.websiteService} · 内存可用 ${gb(p.memory.availableBytes??p.memory.freeBytes)} / ${gb(p.memory.totalBytes)} · 磁盘剩余 ${gb(p.disk.availableBytes)}`:'尚无巡检快照';
 $('#send').disabled=busy||!s.running||!s.configured;$('#budget').textContent=s.budget?`独立测试用量 ${s.budget.usedTokens} / ${s.budget.maxTokens} token；无后台自动模型任务。`:'';
 }catch(error){$('#status').textContent=error.message;$('#send').disabled=true;}}
 $('#refresh').onclick=refresh;
 $('#ask').onsubmit=async event=>{event.preventDefault();if(busy)return;const question=$('#question').value.trim();if(!question)return;busy=true;$('#send').disabled=true;$('#thread .empty')?.remove();const q=document.createElement('p');q.className='chat-user';q.textContent=question;$('#thread').append(q);$('#question').value='';const a=document.createElement('article');a.className='answer';a.textContent='正在检查…';$('#thread').append(a);try{a.textContent=(await api('chat',{question})).reply;}catch(error){a.textContent=error.message;$('#question').value=question;}finally{busy=false;await refresh();$('#thread').scrollTop=$('#thread').scrollHeight;}};
 refresh();
})();
