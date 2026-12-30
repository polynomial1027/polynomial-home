const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
function createOpenClawApi({ requireUser, body, json, appendAudit, state, save, directory = process.env.POLYNOMIAL_OPENCLAW_DIR || path.join(os.homedir(), '.local/share/polynomial-openclaw'), fetcher = fetch }) {
  let busy = false;
  const read = name => { try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { return null; } };
  return async (req, res, url) => {
    if (!url.pathname.startsWith('/api/admin/openclaw')) return false;
    const user = requireUser(req, res, 'admin'); if (!user) return true;
    const connection = read('connection.json');
    try {
      if (url.pathname === '/api/admin/openclaw/status' && req.method === 'GET') {
        let running = false;
        if (connection) try { running = (await fetcher('http://127.0.0.1:18789/healthz', {signal:AbortSignal.timeout(2500)})).ok; } catch {}
        const ledger = read('relay-ledger.json');
        json(res, 200, { installed: Boolean(connection), running, version: connection?.version || null, mode: 'readonly', snapshot: read('workspace/server-status.json'), budget: ledger?.budget || null, configured: Boolean(connection?.configured) });
      } else if (url.pathname === '/api/admin/openclaw/chat' && req.method === 'POST') {
        if (!connection) throw new Error('OpenClaw 尚未安装');
        if (busy) throw new Error('请等待上一条服务器巡检回答完成');
        const data = await body(req);
        if (typeof data.question !== 'string' || !data.question.trim() || data.question.length > 2000) throw new Error('请输入1至2000字的问题');
        busy = true;
        try {
          const snapshot = read('workspace/server-status.json');
          const response = await fetcher('http://127.0.0.1:18789/v1/chat/completions', { method:'POST', signal:AbortSignal.timeout(90000), headers:{Authorization:`Bearer ${connection.token}`,'Content-Type':'application/json','x-openclaw-agent-id':'main'}, body:JSON.stringify({model:'openclaw:main',stream:false,max_tokens:1024,user:`polynomial-admin-${user.id}`,messages:[{role:'user',content:`你是服务器管家。当前阶段仅允许只读巡检；请根据下面实际采集的快照回答问题，不声称执行了修改。\n快照：${JSON.stringify(snapshot)}\n问题：${data.question}`} ]}) });
          if (!response.ok) throw new Error(`OpenClaw 返回 HTTP ${response.status}；请查看测试预算与服务状态`);
          const result = await response.json(), reply = result.choices?.[0]?.message?.content;
          if (typeof reply !== 'string' || !reply.trim()) throw new Error('OpenClaw 未返回可显示的回答');
          appendAudit({user,action:'openclaw-readonly-chat',req,detail:data.question.slice(0,120)}); save(state);
          json(res,200,{reply:reply.slice(0,12000),mode:'readonly'});
        } finally { busy = false; }
      } else json(res,404,{error:'OpenClaw 接口不存在'});
    } catch (error) { json(res,400,{error:error.message}); }
    return true;
  };
}
module.exports = {createOpenClawApi};
