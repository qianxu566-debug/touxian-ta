const {chromium}=require('playwright-core'),assert=require('node:assert/strict'),fs=require('node:fs');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
 const page=await browser.newPage({viewport:{width:360,height:810}});
 await page.route('**/*',route=>route.request().url().includes('good')?route.fulfill({contentType:'image/svg+xml',body:'<svg width="4" height="4" xmlns="http://www.w3.org/2000/svg"></svg>'}):route.abort());
 await page.setContent('<main></main><style>img{width:40px;height:40px}</style>');
 const js=fs.readFileSync('assets/cover-recovery.js','utf8');
 await page.evaluate(async source=>{
 const {bindCoverRecovery,refreshVisibleCovers}=await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
 const root=document.querySelector('main');
 window.url='https://p.byteimg.com/bad';
 window.refresh=()=>refreshVisibleCovers(root);
 window.show=(id)=>{root.innerHTML='<a data-open-book="'+id+'"><img class="coverImg" src="'+window.url+'"></a>'};
 bindCoverRecovery(root,async id=>({primary:window.url,alternate:id==='2'?'https://a.fqnovelpic.com/good':null}));
 show('1');
 },js);
 await page.waitForSelector('img[style]',{state:'attached'});
 await page.evaluate(()=>{window.url='https://p.byteimg.com/good';refresh()});
 await page.waitForFunction(()=>document.querySelector('img').naturalWidth>0);
 await page.evaluate(()=>{window.url='https://p.byteimg.com/bad';show('2')});
 await page.waitForFunction(()=>document.querySelector('img').naturalWidth>0);
 assert.equal(await page.locator('img').getAttribute('src'),'https://a.fqnovelpic.com/good');
 await page.evaluate(()=>{show('1')});await page.waitForSelector('img[style]',{state:'attached'});
 await page.evaluate(()=>{window.url='https://p.byteimg.com/good-3';show('3')});
 await page.waitForTimeout(1750);
 assert.equal(await page.locator('img').getAttribute('src'),'https://p.byteimg.com/good-3');
 console.log('cover recovery OK');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

