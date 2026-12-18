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
      const {dailyLabel,getTrend,windowMetric}=await import('/assets/daily.js');
      document.querySelector('.list').classList.toggle('dense',dense);
      const pill=document.querySelector('.deltaPill');
      const rowWithState=(readers,d,p,state)=>[readers,d,p,null,null,null,null,null,[],state];
      return [null,[100,0,0],rowWithState(100,0,0,'legacy'),rowWithState(100,0,0,'flat'),
       rowWithState(100,0,0,'unverified_source'),rowWithState(100,0,0,'pending'),
       rowWithState(100,0,0,'detail_pair'),rowWithState(110,10,10,'detail_pair'),
       rowWithState(80,-20,-20,'detail_pair')].map(row=>{
       const t=getTrend({books:{a:row}},'a');
       pill.textContent=dailyLabel(t).text;
       return [pill.textContent,!pill.textContent||pill.getBoundingClientRect().right<=innerWidth+1,windowMetric(t,1).d];
      });
    },dense);
    assert.deepEqual(result.map(x=>x[0]),['','','','','','','与昨日持平','▲ 10 · +10.0%','▼ 20 · -20.0%']);
    assert.ok(result.every(x=>x[1]));
    assert.deepEqual(result.map(x=>x[2]),[null,null,null,null,null,null,0,10,-20]);
   }
  }
  await page.clock.setFixedTime(new Date('2026-12-16T23:30:00+08:00'));
  const contextChecks=await page.evaluate(async()=>{
   const {decodeDebutPool,dailyLabel,readerNote,renderTrendPanel,visibleDailyTrend}=await import('/assets/daily.js');
   const {dayString}=await import('/assets/reader.js?v=33');
   const {renderDailyDetailTable}=await import('/assets/detail.js');
   const today=dayString();
   const yesterday=dayString(Date.now()-86400000);
   const row=(state,readers=100,d1=10)=>{
    const r=Array(28).fill(null);
    Object.assign(r,{0:'123',1:'Test',5:[],7:readers,22:d1,23:25,24:200,25:[[0,readers-d1],[1,readers]],27:state});
    return r;
   };
   const makeBook=(r,date=today)=>decodeDebutPool({latestDate:date,dates:[yesterday,today],books:[r]}).books[0];
   const label=(b,readers=b.readers)=>dailyLabel(visibleDailyTrend(b._t,{date:b._debutLatestDate,readers})).text;
   const verified=makeBook(row('detail_pair'));
   const legacy=makeBook(row(undefined));
   const zeroBase=makeBook(row('detail_pair',100,100));
   const pending=makeBook(row('pending',100,0));
   const stale=makeBook(row('detail_pair'),dayString(Date.now()-2*86400000));
   const dates=[yesterday,today];
   const payload={latestDate:today,dates,books:{123:[100,10,11.11,25,33.33,null,null,200,verified._t.series,'detail_pair']}};
   const panelNode=document.createElement('template');
   panelNode.innerHTML=renderTrendPanel(payload,'123',1,{readers:90});
   const verifiedPanel=document.createElement('template');
   verifiedPanel.innerHTML=renderTrendPanel(payload,'123',1,{readers:100});
   const dailyTable=document.createElement('template');
   dailyTable.innerHTML=renderDailyDetailTable(verified._t.series,[],dates,7,verified._t);
   const hiddenTable=document.createElement('template');
   hiddenTable.innerHTML=renderDailyDetailTable(verified._t.series,[],dates,7,null);
   const check={
    notes:[
     readerNote({state:'no_today',series:[[0,120]],readers:120},['2026-11-28'],today),
     readerNote({state:'no_today',series:[],readers:120},[],today),
     readerNote({state:'no_yesterday'},[],today),
     readerNote(null,[],today),
     readerNote(verified._t,dates,today),
    ],
    verified:label(verified),
    legacy:label(legacy),
    legacyWeek:legacy._t.d7,
    legacyWords:legacy._t.dw1,
    zeroBase:label(zeroBase),
    pending:label(pending),
    stale:label(stale),
    mismatch:label(verified,90),
    trendPanelMismatch:panelNode.content.querySelector('[data-range="1"]').textContent.includes('+11.1%'),
    chartVerified:verifiedPanel.content.querySelector('.tcDelta').textContent.includes('+10'),
    chartMismatch:panelNode.content.querySelector('.tcDelta').textContent,
    tableVerified:dailyTable.content.querySelector('.ddDelta.up').textContent,
    tableUnverified:hiddenTable.content.querySelector('.ddDelta.up'),
   };
   const now=Date.now;
   try {
    Date.now=()=>now()+86400000;
    const carry=visibleDailyTrend(verified._t,{date:today,readers:100});
    check.afterMidnight=dailyLabel(carry);
    check.overnightFlat=dailyLabel(visibleDailyTrend({...verified._t,d1:0,p1:0},{date:today,readers:100})).text;
    check.overnightUnverified=label(pending);
    check.overnightMismatch=label(verified,101);
    check.overnightPanel=renderTrendPanel(payload,'123',1,{readers:100}).includes('12-16 较 12-15');
    dailyTable.innerHTML=renderDailyDetailTable(verified._t.series,[],dates,7,carry);
    check.overnightTable=dailyTable.content.querySelector('.ddDelta.up')?.textContent;
    Date.now=()=>now()+2*86400000;
    check.expired=label(verified);
   } finally {
    Date.now=now;
   }
   return check;
  });
  assert.deepEqual(contextChecks,{
   notes:['11-28 实测','历史在读','缺昨日数据','暂无日记录',''],
   verified:'▲ 10 · +11.1%',legacy:'',legacyWeek:25,legacyWords:200,zeroBase:'▲ 100',
   pending:'',stale:'',mismatch:'',trendPanelMismatch:false,chartVerified:true,chartMismatch:'',tableVerified:'+10',tableUnverified:null,afterMidnight:{kind:'up',comparison:'12-16 较 12-15',text:'▲ 10 · +11.1%'},
   overnightFlat:'持平',overnightUnverified:'',overnightMismatch:'',overnightPanel:true,overnightTable:'+10',expired:'',
  });
  // Simulate a corrected publication while the App remains open on today's data.
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  const checkSource=html.slice(html.indexOf('let nextReaderCheck='),html.indexOf('function refreshReaderDay()'));
  const sync=await page.evaluate(async checkCode=>{
    const {dayString}=await import('/assets/reader.js?v=33');
    const today=dayString(), calls=[];
    let trends={latestDate:today}, activeDataVer='old', cachedVers={trends:'old'};
    let status={day:today,revision:'new',trendVersion:'old'};
    const trendsReady=true,coreReady=true,activeTaskPromises=new Map(),books=[],source={books};
    const fetchWithRetry=async url=>{
      calls.push(url);
      return {data:url.endsWith('json')?status:{dataVer:'new',latestDate:today,subVers:{core:'new',trends:'new'}}};
    };
    const loadTrends=async()=>({latestDate:today,books:{abc:[]}});
    const noop=()=>{}, applyStartupData=noop, writeCachedData=noop, hydrateBooks=noop,
      hydrateExtraBooks=noop,refreshViewAfter=noop,syncDatasets=noop;
    const check=eval(checkCode+'; (async()=>{nextReaderCheck=0;await checkMorningPublication();})');
    await check();
    status.trendVersion='new';
    await check();
    return [activeDataVer,cachedVers.trends,calls];
  },checkSource);
  assert.deepEqual(sync,['new','new',['./data/reader-status.json','./data/reader-status.json','./data/boot.json.gz']]);
  console.log('mobileDelta lateData oldFormat debutProof date readerMismatch passed');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
