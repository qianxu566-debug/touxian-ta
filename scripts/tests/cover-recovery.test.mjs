import {test} from 'node:test';
import assert from 'node:assert/strict';
import {nextCover,makeCoverQueue} from '../../assets/cover-recovery.js';
test('bounded retries and offline',()=>{
 const base={online:true,visible:true,primary:'https://p.byteimg.com/a',attempt:1};
 assert.deepEqual([1,2,3].map(attempt=>nextCover({...base,attempt})?.waitMs),[1500,5000,undefined]);
 assert.equal(nextCover({...base,online:false}),null);
 assert.equal(nextCover({...base,alternate:'https://fakebyteimg.com/a'}).url,base.primary);
 assert.equal(nextCover({...base,alternate:'https://p.byteimg.com/b'}).url,'https://p.byteimg.com/b');
});
test('queue cancellation and shared work',async()=>{
 let running=0,max=0,count=0;
 const q=makeCoverQueue();
 const job=async()=>{max=Math.max(max,++running);count++;await new Promise(r=>setTimeout(r,5));running--};
 const all=Array.from({length:30},(_,i)=>q.enqueue(i,job));
 assert.equal(q.enqueue(2,job),all[2]);
 q.cancel(29);await Promise.all(all);
 assert.equal(max,3);assert.equal(count,29);
});

