import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { dispatchWorkflow, resolveDispatchTarget, withScheduleMetadata } from '../src/index.mjs';

test('resolveDispatchTarget maps all 11 Beijing Time schedule slots accurately', () => {
  const utcMs = (iso) => Date.parse(iso);

  const deep = resolveDispatchTarget('53 19 * * 6', utcMs('2026-12-05T19:53:00Z'));
  assert.equal(deep.workflow, 'pages.yml');
  assert.deepEqual(deep.inputs, { mode: 'deep', only_if_needed: 'true' });

  const dailyMain = resolveDispatchTarget('23 1,2,5,9,11,13,15,17,21,23 * * *', utcMs('2026-12-04T21:23:00Z'));
  assert.equal(dailyMain.workflow, 'pages.yml');
  assert.deepEqual(dailyMain.inputs, { mode: 'daily', only_if_needed: 'true' });

  const debutCovers = resolveDispatchTarget('23 1,2,5,9,11,13,15,17,21,23 * * *', utcMs('2026-12-04T23:23:00Z'));
  assert.equal(debutCovers.workflow, 'debut-radar.yml');
  assert.deepEqual(debutCovers.inputs, { mode: 'covers-only' });

  const debutFull = resolveDispatchTarget('23 1,2,5,9,11,13,15,17,21,23 * * *', utcMs('2026-12-05T11:23:00Z'));
  assert.equal(debutFull.workflow, 'debut-radar.yml');
  assert.deepEqual(debutFull.inputs, { mode: 'full', only_if_needed: 'true' });

  const recovery=withScheduleMetadata(resolveDispatchTarget(utcMs('2026-12-05T14:23:00Z')),utcMs('2026-12-05T14:23:00Z'));
  assert.equal(recovery.workflow,'debut-radar.yml');
  assert.equal(recovery.inputs.task_key,'2026-12-05/debut-recovery/22:23');
  assert.equal(recovery.inputs.only_if_needed,'true');
  for (const h of ['01', '05', '09', '13', '17']) {
    const ref = resolveDispatchTarget('23 1,2,5,9,11,13,15,17,21,23 * * *', utcMs(`2026-12-05T${h}:23:00Z`));
    assert.equal(ref.workflow, 'refresh-12h.yml');
    assert.deepEqual(ref.inputs, {});
  }
});

test('dispatchWorkflow sends GitHub workflow_dispatch POST with Bearer token and handles errors', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };

  const env = {
    GITHUB_TOKEN: 'ghp_test_token',
    GITHUB_OWNER: 'qianxu566-debug',
    GITHUB_REPO: 'touxian-ta',
    GITHUB_REF: 'main',
  };

  const res = await dispatchWorkflow(
    { workflow: 'debut-radar.yml', label: 'test', inputs: { mode: 'full', only_if_needed: 'true' } },
    env,
    mockFetch
  );
  assert.equal(res.dispatched, true);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/qianxu566-debug/touxian-ta/actions/workflows/debut-radar.yml/dispatches'
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_test_token');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    ref: 'main',
    inputs: { mode: 'full', only_if_needed: 'true' },
  });

  // Empty inputs omits `inputs` field for refresh-12h.yml compatibility
  await dispatchWorkflow({ workflow: 'refresh-12h.yml', label: 'ref', inputs: {} }, env, mockFetch);
  assert.deepEqual(JSON.parse(calls[1].init.body), { ref: 'main' });

  await assert.rejects(
    () => dispatchWorkflow({ workflow: 'pages.yml', inputs: {} }, { GITHUB_TOKEN: '' }, mockFetch),
    /Missing GITHUB_TOKEN/
  );
});

test('Worker fetch exposes read-only /health endpoint', async () => {
  const okRes = await worker.fetch(new Request('https://example.workers.dev/health'));
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.slots, 14);

  const missRes = await worker.fetch(new Request('https://example.workers.dev/'));
  assert.equal(missRes.status, 404);
});

test('metadata names the original Beijing business day and distinguishes publish tasks', () => {
  const instant = Date.parse('2026-12-04T21:23:00Z');
  const target = resolveDispatchTarget(instant);
  const withTime = withScheduleMetadata(target, instant);
  assert.equal(withTime.inputs.scheduled_time, '2026-12-04T21:23:00.000Z');
  assert.equal(withTime.inputs.task_key, '2026-12-05/daily/05:23');
  assert.equal(withTime.inputs.only_if_needed, 'true');
  assert.equal(resolveDispatchTarget(Date.parse('2026-12-04T21:24:00Z')), null);
  assert.equal(resolveDispatchTarget('53 19 * * 6', instant), null);
});
