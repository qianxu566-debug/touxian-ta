const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const root=path.resolve(__dirname,'../..');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try {
  const page=await browser.newPage({isMobile:true,viewport:{width:360,height:800}});
  await page.route('**/*',route=>{
   const name=new URL(route.request().url()).pathname;
   if(name==='/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/assets/site.css"><div class="list"><article class="book"><span class="deltaPill"></span></article></div>'});
   const file=path.join(root,name);
   return fs.existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await page.goto('https://reader.test/');
  for(const width of [360,390]){
   await page.setViewportSize({width,height:800});
   for(const dense of [false,true]) {
    const result=await page.evaluate(async dense=>{
      const {dailyLabel,getTrend}=await import('/assets/daily.js');
      document.querySelector('.list').classList.toggle('dense',dense);
      const pill=document.querySelector('.deltaPill');
      return [null,[100,0,0],[110,10,10],[80,-20,-20],[100,null,null,null,null,null,null,null,[],'pending']].map(row=>{
       const t=getTrend({books:{a:row}},'a');
       pill.textContent=dailyLabel(t,!!row).text;
       return [pill.textContent,pill.offsetWidth>0&&pill.getBoundingClientRect().right<=innerWidth+1];
      });
    },dense);
    assert.deepEqual(result.map(x=>x[0]),['趋势加载中','与昨日持平','▲ 10 · +10.0%','▼ 20 · -20.0%','在读待更新']);
    assert.ok(result.every(x=>x[1]));
   }
  }
  console.log('mobileDelta lateData oldFormat passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
