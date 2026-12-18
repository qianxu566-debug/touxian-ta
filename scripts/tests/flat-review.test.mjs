import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readGzJson, writeGzJson} from '../lib.mjs';
import {reviewFlats} from '../flat-review.mjs';

function fixture(t, n = 4) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flat-review-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const file = day => path.join(root,'data/days/2026-12-' + day + '.json.gz');
  for (const day of [17,18]) {
    const date = '2026-12-' + day;
    const rows = {}, sourceById = {};
    for (let i=1;i<=n;i++) {
      rows[i] = [Date.parse(date+'T05:40:00+08:00')/1000, 20000-i, 54321];
      sourceById[i] = i%2 ? 'rank' : 'detail';
    }
    writeGzJson(file(day), {date,rows,sourceById,quality:{phase:'complete',suspect:false}, provisional:[]});
  }
  let ms = Date.parse('2026-12-18T10:23:00+08:00');
  const opts = {root,now:()=>ms,wait:async delay=>{ms+=delay;}};
  return {file,opts,advance:dt=>{ms+=dt;}};
}
const reply = (bookId,readCount) => ({data:{code:0,data:{bookId,readCount}}});

test('rechecks exact pairs only, preserves evidence and word counts, runs once', async t => {
  const {file,opts} = fixture(t,6);
  const today = readGzJson(file(18));
  today.rows[5][1]++;
  today.sourceById[6]='library';
  writeGzJson(file(18),today);
  const yesterday = fs.readFileSync(file(17));
  const calls = [];
  opts.request = async url => {
    calls.push(opts.now());
    const id = new URL(url).searchParams.get('bookId');
    return [null,reply('1','18000'),reply('2',19998),reply('4',12345),reply('4','')][id];
  };
  const result = await reviewFlats(opts);
  assert.deepEqual([result.eligible,result.checked,result.changed,result.failed,result.remaining],[4,2,1,2,2]);
  const after = readGzJson(file(18));
  assert.deepEqual(after.flatReview.originals[1],{row:today.rows[1],source:'rank'});
  assert.deepEqual(after.rows[1],[calls[0]/1000,18000,54321]);
  assert.equal(after.sourceById[1],'detail');
  assert.equal(after.quality.flat,4);
  for (const i of [3,4,5,6]) assert.deepEqual(after.rows[i],today.rows[i]);
  assert.deepEqual(fs.readFileSync(file(17)),yesterday);
  assert.equal(await reviewFlats(opts),undefined);
  assert.equal(calls.length,4);
  assert.ok(calls[3]-calls[0]>=375);
});

test('skips early, suspect, incomplete, and provisional runs', async t => {
  const {file,opts,advance} = fixture(t);
  advance(-1);
  assert.equal(await reviewFlats(opts),undefined);
  advance(1);
  for (const change of [{quality:{phase:'complete',suspect:true}},
    {quality:{phase:'partial',suspect:false}}, {provisional:['2'],quality:{phase:'complete',suspect:false}}]) {
    writeGzJson(file(18),{...readGzJson(file(18)),...change});
    assert.equal(await reviewFlats(opts),undefined);
  }
});

test('stops on rate limit and preserves all original rows', async t => {
  const {file,opts} = fixture(t);
  const before = readGzJson(file(18));
  opts.request = async () => {throw Object.assign(new Error('429'),{rateLimited:true});};
  const result = await reviewFlats(opts);
  assert.equal(result.reason,'paused');
  assert.equal(result.failed,1);
  assert.deepEqual(readGzJson(file(18)).rows,before.rows);
});

test('discards cross-day responses without writing', async t => {
  const {file,opts,advance} = fixture(t);
  const before = fs.readFileSync(file(18));
  opts.request = async () => {advance(86400000);return reply('1',22);};
  assert.equal(await reviewFlats(opts),undefined);
  assert.deepEqual(fs.readFileSync(file(18)),before);
});

test('time budget stops slow checks', async t => {
  const {opts,advance} = fixture(t);
  opts.request = async () => {advance(480000);return reply('1',22);};
  const result = await reviewFlats(opts);
  assert.equal(result.reason,'time-budget');
  assert.equal(result.checked,0);
});

test('caps large queues without silently claiming completion', async t => {
  const {opts} = fixture(t,3002);
  opts.request = async url => reply(new URL(url).searchParams.get('bookId'),12345);
  const result = await reviewFlats(opts);
  assert.equal(result.reason,'limit');
  assert.equal(result.checked,3000);
  assert.equal(result.remaining,2);
});
