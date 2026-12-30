(() => {
 fetch('/api/me',{cache:'no-store'}).then(r=>r.json()).then(({user})=>{
  if(user?.role!=='admin')return;
  const parent=document.querySelector('[data-view="labs"]')||document.querySelector('#homeLabs .directory-grid');if(!parent)return;
  const article=document.createElement('article');article.className='card lab-launch-card';
  const title=document.createElement('h2');title.textContent='OpenClaw 服务器管家';
  const description=document.createElement('p');description.className='muted';description.textContent='查看服务状态、资源用量，获取只读巡检建议。';
  const link=document.createElement('a');link.className='button primary';link.href='/labs/openclaw.html';link.textContent='打开服务器管家 →';
  article.append(title,description,link);parent.append(article);
 }).catch(()=>{});
})();
