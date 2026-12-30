const {test,expect}=require('@playwright/test');
test('admin opens the readonly server agent on mobile and sends a normal question',async({page})=>{
 await page.request.post('/api/login',{data:{username:'fixtureadmin',password:'fixture-admin-password'}});
 const snapshot={at:new Date().toISOString(),memory:{availableBytes:2*1024**3,totalBytes:3*1024**3},disk:{availableBytes:60*1024**3},websiteService:'active'};
 await page.route('**/api/admin/openclaw/status',r=>r.fulfill({json:{installed:true,running:true,configured:true,version:'test',snapshot,budget:{maxTokens:50000,usedTokens:0}}}));
 await page.route('**/api/admin/openclaw/chat',r=>r.fulfill({json:{reply:'主页服务 active，磁盘剩余60GB。这里只读状态，没有执行修改。',mode:'readonly'}}));
 await page.setViewportSize({width:390,height:844});await page.goto('/app.html#labs');
 await expect(page.locator('[data-view="labs"]')).toBeVisible();if(await page.locator('#briefDialog').isVisible())await page.getByRole('button',{name:'关闭每日回顾'}).click();
 await page.getByRole('link',{name:'打开服务器管家'}).click();await expect(page).toHaveURL(/\/labs\/openclaw\.html$/);
 await expect(page.locator('#summary')).toContainText('主页服务：active');await page.locator('#question').fill('主页服务正常吗？');await page.locator('#send').click();
 await expect(page.locator('#thread')).toContainText('没有执行修改');expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:'/tmp/polynomial-openclaw-mobile.png',fullPage:true});
});
