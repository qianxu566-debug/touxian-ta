import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from './setup.ts';

test('feedback emails text and a picture only to the configured destination and deduplicates retries', async () => {
  const outgoing: Array<Record<string, unknown>> = [];
  const { call } = fixture({
    RESEND_API_KEY:'test-key',
    MAIL_FROM:'sender@example.test',
    FEEDBACK_TO:'owner@example.test',
    MAIL_FETCH:async (_url, options) => {
      outgoing.push(JSON.parse(String(options?.body)));
      return new Response('{}', { status:200 });
    },
  });
  const report = { requestId:randomUUID(), message:'手机上简介打不开', images:['/9j//9k='], to:'elsewhere@example.test' };
  assert.equal((await call('POST','/feedback', { ...report, images:['YWJj'] })).status, 400);
  assert.equal((await call('POST','/feedback', report, undefined, 'https://elsewhere.example')).status, 403);
  assert.equal((await call('POST','/feedback', report)).status, 202);
  assert.equal((await call('POST','/feedback', report)).status, 202);
  assert.equal((await call('POST','/feedback', { ...report, requestId:randomUUID() })).status, 429);
  assert.equal(outgoing.length, 1);
  assert.deepEqual(outgoing[0].to, ['owner@example.test']);
  assert.equal(outgoing[0].text, report.message);
  assert.deepEqual(outgoing[0].attachments, [{ filename:'截图-1.jpg', content:report.images[0] }]);
});
