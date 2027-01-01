function valid(src, now=Date.now()) {
  try {
    const u=new URL(src);
    return u.protocol==='https:' && /(^|\.)(byteimg\.com|fqnovelpic\.com|bytecdn\.cn|toutiaoimg\.com)$/.test(u.hostname)
      && (!u.searchParams.has('x-expires') || Number(u.searchParams.get('x-expires'))*1000>now);
  } catch { return false; }
}

export function nextCover({primary,alternate,attempt,online,visible,nowMs}) {
  if (!online || !visible || attempt>2) return null;
  const alt=valid(alternate,nowMs) && alternate!==primary;
  const url=alt && (attempt===1 || !valid(primary,nowMs)) ? alternate : primary;
  return valid(url,nowMs) ? {url,waitMs:attempt===1?(alt?0:1500):5000} : null;
}

export function makeCoverQueue(limit=3) {
  let count=0;
  const all=new Map(),waiting=new Map();
  function pump() {
    while(count<limit && waiting.size) {
      const [key,{job,resolve,reject}]=waiting.entries().next().value;
      count++; waiting.delete(key);
      Promise.resolve().then(job).then(resolve,reject).finally(()=>{count--;all.delete(key);pump();});
    }
  }
  return {
    enqueue(key,job) {
      if(!all.has(key)) {
        const p=new Promise((resolve,reject)=>waiting.set(key,{job,resolve,reject}));
        all.set(key,p);pump();
      }
      return all.get(key);
    },
    cancel(key) {
      if(waiting.has(key)) {waiting.get(key).resolve();waiting.delete(key);all.delete(key);}
    }
  };
}

const queue=makeCoverQueue(), bindings=new WeakMap();
const visible=img=> {
  const rect=img.getBoundingClientRect();
  return !document.hidden && rect.width>0 && rect.bottom>0 && rect.top<innerHeight;
};
function preload(url) {
  return new Promise(resolve=>{
    const pic=new Image();
    const timer=setTimeout(()=>{pic.removeAttribute('src');resolve(false);},12000);
    pic.referrerPolicy='no-referrer';
    pic.onload=pic.onerror=()=>{clearTimeout(timer);resolve(pic.naturalWidth>0);};
    pic.src=url;
  });
}

export function refreshVisibleCovers(root) {bindings.get(root)?.();}
export function bindCoverRecovery(root,resolveUrls) {
  const pending=new Map();
  const idOf=img=>img.closest('[data-open-book]')?.dataset.openBook ||
    img.closest('.dHeroCard')?.querySelector('[data-book-id]')?.dataset.bookId;
  const current=(img,s)=>root.contains(img)&&pending.get(img)===s&&idOf(img)===s.id;
  function clear(img) {
    const s=pending.get(img);
    if(!s)return;
    observer.unobserve(img);clearTimeout(s.timer);s.retry?.remove();pending.delete(img);
  }
  function install(img,s,url) {
    if(!current(img,s))return;
    s.loading=true;img.loading='eager';img.src=url;
    s.timer=setTimeout(()=>{if(current(img,s)&&s.loading)failed({target:img});},12000);
  }
  async function run(img,s,reset=false) {
    if(!current(img,s))return clear(img);
    if(!visible(img)||!navigator.onLine||s.loading)return;
    s.loading=true;
    const {primary,alternate}=await resolveUrls(s.id).catch(()=>({}));
    if(!current(img,s))return;
    s.loading=false;
    if(primary && primary!==s.primary && valid(primary)) {
      s.primary=primary;s.attempt=0;s.retry?.remove();s.retry=null;
      return install(img,s,primary);
    }
    if(reset && s.attempt>2 && Date.now()-s.resetAt>=60000) {
      s.resetAt=Date.now();s.attempt=2;
    }
    const next=nextCover({primary:s.primary,alternate,attempt:s.attempt,online:true,visible:true});
    if(!next) {
      if(s.retry)return;
      const retry=document.createElement('span');
      retry.className='coverRetry';retry.textContent='重试封面';retry.tabIndex=0;
      retry.setAttribute('role','button');
      retry.onclick=e=>{e.preventDefault();e.stopPropagation();s.attempt=1;run(img,s);};
      retry.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();retry.click();}};
      s.retry=retry;img.after(retry);return;
    }
    s.loading=true;
    s.timer=setTimeout(async()=>{
      if(!current(img,s))return;
      const ok=await queue.enqueue(s.id+'|'+next.url,()=>visible(img)&&navigator.onLine&&preload(next.url));
      if(!current(img,s))return;
      s.loading=false;
      if(!visible(img)||!navigator.onLine)return;
      if(ok)return install(img,s,next.url);
      s.attempt++;run(img,s);
    },next.waitMs);
  }
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries)if(e.isIntersecting&&pending.has(e.target))run(e.target,pending.get(e.target),true);
  });
  function failed({target:img}) {
    if(!img.matches?.('img.coverImg'))return;
    const id=idOf(img);
    if(!id)return;
    img.style.opacity='0';
    let s=pending.get(img);
    if(!s) {
      s={id,primary:img.src,attempt:1,resetAt:0};
      pending.set(img,s);observer.observe(img);
    } else {
      clearTimeout(s.timer);s.loading=false;s.attempt++;
    }
    run(img,s);
  }
  function loaded({target:img}) {
    if(watching.has(img))unwatch(img);
    if(img.naturalWidth && pending.has(img)){img.style.opacity='';clear(img);}
  }
  // A stalled initial WebView image request may never dispatch 'error'.
  // Only probe visible images; leave the original request alive until a backup loads.
  const watching=new Map();
  function unwatch(img){
    clearTimeout(watching.get(img));watching.delete(img);initial.unobserve(img);
  }
  const initial=new IntersectionObserver(entries=>{
    for(const {target:img,isIntersecting} of entries){
      if(!watching.has(img))continue;
      clearTimeout(watching.get(img));
      if(!isIntersecting)continue;
      watching.set(img,setTimeout(()=>{
        unwatch(img);
        if(!pending.has(img)&&!img.complete&&root.contains(img)&&visible(img))failed({target:img});
      },3500));
    }
  });
  const watch=()=>{
    for(const img of root.querySelectorAll('img.coverImg')){
      if(!img.src||pending.has(img)||watching.has(img)||!idOf(img))continue;
      if(img.complete){if(!img.naturalWidth)failed({target:img});continue;}
      watching.set(img,0);initial.observe(img);
    }
  };
  const cleanup=new MutationObserver(()=>{
    for(const img of pending.keys())if(!root.contains(img))clear(img);
    for(const img of watching.keys())if(!root.contains(img)||pending.has(img))unwatch(img);
    watch();
  });
  watch();
  cleanup.observe(root,{subtree:true,childList:true});
  const refresh=()=>pending.forEach((s,img)=>run(img,s,true));
  bindings.set(root,refresh);
  root.addEventListener('error',failed,true);root.addEventListener('load',loaded,true);
  window.addEventListener('online',refresh);document.addEventListener('visibilitychange',refresh);
  return ()=>{
    watching.forEach((s,img)=>unwatch(img));initial.disconnect();
    pending.forEach((s,img)=>clear(img));cleanup.disconnect();observer.disconnect();bindings.delete(root);
    root.removeEventListener('error',failed,true);root.removeEventListener('load',loaded,true);
    window.removeEventListener('online',refresh);document.removeEventListener('visibilitychange',refresh);
  };
}
