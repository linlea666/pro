import path from 'node:path';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
const modulePath=process.env.PMI_PLAYWRIGHT_MODULE??path.join(path.dirname(fs.realpathSync(execFileSync('which',['playwright'],{encoding:'utf8'}).trim())),'index.mjs');
const {chromium}=await import(modulePath);
const root=path.resolve('docs/pmi/screenshots');fs.mkdirSync(root,{recursive:true});
const base=process.env.PMI_BASE_URL??'http://localhost:3101';
// One replay compute measured 4.9 s on this machine; this only guards against a stalled request, it is not a latency target.
const T=300000;
const timings={},checks=[],errors=[];
const timed=async(name,fn)=>{const t0=Date.now();const v=await fn();timings[name]=Date.now()-t0;return v;};
// A response event, not the DOM: after a click the previous view is still on screen for a moment.
const dashboardResponse=(p,replay)=>p.waitForResponse(r=>r.url().includes('/api/perp/dashboard')&&r.url().includes('asOf=')===replay,{timeout:T});
await new Promise(r=>setTimeout(r,60000)); // Start after any previous API test rate-limit window.
const browser=await chromium.launch({executablePath:process.env.PMI_BROWSER_EXECUTABLE??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':undefined),headless:true});
const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
let failed=null;
try{
  await page.goto(base+'/perp',{waitUntil:'domcontentloaded',timeout:60000});
  // Click straight away, as a user would: the live request may still be in flight.
  const first=dashboardResponse(page,true);
  await page.getByText('2026-08-19 待核实案例',{exact:true}).click();
  await timed('caseReplayMs',async()=>{await first;await page.getByText('当前合约市场',{exact:true}).waitFor({timeout:T});});
  await page.getByText(/计算时点 2026-08-19 20:15/).first().waitFor({timeout:T});
  checks.push({replayRendered:'2026-08-19 20:15'});
  await page.locator('canvas').first().waitFor({timeout:T});
  for(const width of [360,390,768,1280])for(const theme of ['dark','light']){
    await page.setViewportSize({width,height:900});await page.evaluate(t=>{localStorage.setItem('sl-theme',t);document.documentElement.dataset.theme=t;},theme);await page.waitForTimeout(400);
    const dimensions=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth}));checks.push({width,theme,...dimensions,overflow:dimensions.document>dimensions.viewport});
    await page.screenshot({path:root+'/btc-'+width+'-'+theme+'.png',fullPage:true});
  }
  await page.getByRole('button',{name:'展开专业模式'}).click();await page.screenshot({path:root+'/professional-replay.png',fullPage:true});
  await page.getByRole('slider',{name:'图表共享时点'}).focus();await page.keyboard.press('ArrowLeft');checks.push({keyboardSlider:await page.getByRole('slider').inputValue()});
  const back=dashboardResponse(page,false);
  await page.getByRole('button',{name:'返回最新',exact:true}).click();
  await timed('backToLatestMs',async()=>{await back;await page.getByText('当前合约市场',{exact:true}).waitFor({timeout:T});});
  await page.screenshot({path:root+'/missing-latest.png',fullPage:true});
  const second=dashboardResponse(page,true);
  await page.getByText('2026-08-19 待核实案例',{exact:true}).click();
  await timed('secondCaseReplayMs',async()=>{await second;await page.getByText('当前合约市场',{exact:true}).waitFor({timeout:T});});
  await page.getByText(/计算时点 2026-08-19 20:15/).first().waitFor({timeout:T});
  const outcome=dashboardResponse(page,true);
  await page.getByRole('checkbox',{name:'显式显示事后结果（使用未来数据）'}).check();
  await timed('explicitOutcomeMs',async()=>{await outcome;await page.getByText('事后结果：从决策后第一根小时开盘起算，不能作为当时证据或预测。资金费缺失时净收益未知。',{exact:true}).waitFor({timeout:T});});
  await page.screenshot({path:root+'/explicit-future-outcome.png',fullPage:true});
  await page.waitForTimeout(60000); // Separate heavy replay and failure/fixture phases.
  for(const direction of ['up','down']){
    const fixture=JSON.parse(fs.readFileSync(path.resolve('docs/pmi/fixtures/simulated-83-'+direction+'.json')));
    await page.route('**/api/perp/dashboard?**',r=>r.fulfill({json:fixture}));
    await page.reload({waitUntil:'domcontentloaded'});await page.getByText('模拟数据 · 仅供界面验收，不是真实市场观测',{exact:true}).waitFor({timeout:60000});
    await page.screenshot({path:root+'/simulated-83-'+direction+'.png',fullPage:true});await page.unroute('**/api/perp/dashboard?**');
  }
  await page.route('**/api/perp/dashboard?**',r=>r.abort());await page.reload({waitUntil:'domcontentloaded'});await page.getByRole('button',{name:'重试',exact:true}).waitFor({timeout:60000});await page.screenshot({path:root+'/api-failure.png',fullPage:true});await page.unroute('**/api/perp/dashboard?**');
  await page.waitForTimeout(60000); // Respect the public API rate-limit window before the second client.
  const touch=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const mobile=await touch.newPage();mobile.on('pageerror',e=>errors.push(e.message));
  await mobile.goto(base+'/perp',{waitUntil:'domcontentloaded'});
  const tap=dashboardResponse(mobile,true);
  await mobile.getByText('2026-08-19 待核实案例',{exact:true}).tap();
  await timed('touchReplayMs',async()=>{await tap;await mobile.getByRole('slider',{name:'图表共享时点'}).waitFor({timeout:T});});
  await mobile.getByRole('slider').tap();checks.push({touchSlider:true});await mobile.screenshot({path:root+'/mobile-touch.png',fullPage:true});await touch.close();
}catch(e){failed=String(e&&e.message||e);}
const out={measuredAt:new Date().toISOString(),base,timeoutMs:T,timings,checks,errors,failed};
fs.writeFileSync(path.resolve('docs/pmi/results/ui-checks.json'),JSON.stringify(out,null,2));console.log(JSON.stringify(out));await browser.close();
process.exit(failed?1:0);
