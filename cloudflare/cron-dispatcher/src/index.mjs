/**
 * Cloudflare Worker Cron Dispatcher for touxian-ta.
 * Replaces drifting/dropped free GitHub Actions `on.schedule` triggers with exact-minute
 * `workflow_dispatch` API calls across 3 Cron Triggers (fits Free Plan 5-trigger limit).
 */

const SLOT_BY_UTC_HOUR = Object.freeze({
  1: { workflow: 'refresh-12h.yml', label: '09:23 CST 刷榜+主库续命', inputs: {} },
  2: { workflow: 'pages.yml', label: '10:23 CST 主库日快照兜底', inputs: { mode: 'daily', only_if_needed: 'true' } },
  5: { workflow: 'refresh-12h.yml', label: '13:23 CST 刷榜+主库续命', inputs: {} },
  9: { workflow: 'refresh-12h.yml', label: '17:23 CST 刷榜+主库续命', inputs: {} },
  11: { workflow: 'debut-radar.yml', label: '19:23 CST 首秀全平台深扫', inputs: { mode: 'full', only_if_needed: 'true' } },
  13: { workflow: 'refresh-12h.yml', label: '21:23 CST 刷榜+主库续命', inputs: {} },
  14: { workflow: 'debut-radar.yml', label: '22:23 CST conditional debut recovery', inputs: { mode: 'full', only_if_needed: 'true' } },
  15: { workflow: 'debut-radar.yml', label: '23:23 CST 首秀全扫兜底', inputs: { mode: 'full', only_if_needed: 'true' } },
  17: { workflow: 'refresh-12h.yml', label: '01:23 CST 刷榜+主库续命', inputs: {} },
  21: { workflow: 'pages.yml', label: '05:23 CST 每日全库主槽', inputs: { mode: 'daily', only_if_needed: 'true' } },
  23: { workflow: 'debut-radar.yml', label: '07:23 CST 首秀封面续命', inputs: { mode: 'covers-only' } },
});

const DEEP_WEEKLY_SLOT = Object.freeze({
  workflow: 'pages.yml',
  label: '周日 03:53 CST 全平台水线深扫',
  inputs: { mode: 'deep', only_if_needed: 'true' },
});

const AUDIT_SLOT = Object.freeze({
  workflow: 'health-audit.yml', label: '独立巡检', inputs: {},
});
const AUDIT_CRON = '30 0,3 * * *';

export function slotIdentity(workflow, ts) {
  const beijing = new Date(ts + 8 * 3600000).toISOString();
  const day = beijing.slice(0, 10);
  const slot = beijing.slice(11, 16);
  const task = ({
    'health-audit.yml': { '08:30': 'audit', '11:30': 'audit' },
    'pages.yml': { '03:53': 'deep', '05:23': 'daily', '10:23': 'daily' },
    'refresh-12h.yml': Object.fromEntries(
      ['01:23','05:23','09:23','13:23','17:23','21:23'].map(time => [time, 'refresh'])
    ),
    'debut-radar.yml': { '07:23': 'debut-covers', '19:23': 'debut', '22:23': 'debut-recovery', '23:23': 'debut' },
  })[workflow]?.[slot];
  if (!task) return null;
  return {day, slot, task, key: day + '/' + task + '/' + slot, scheduledTime: new Date(ts).toISOString()};
}

export function resolveDispatchTarget(cronOrMs, scheduledTimeMs = Date.now()) {
  const ts = typeof cronOrMs === 'number' ? cronOrMs : scheduledTimeMs;
  const d = new Date(ts);
  const utcDay = d.getUTCDay();
  const utcHour = d.getUTCHours();
  const utcMin = d.getUTCMinutes();
  const audit = utcMin === 30 && (utcHour === 0 || utcHour === 3);
  if (cronOrMs === AUDIT_CRON || (typeof cronOrMs === 'number' && audit)) {
    return audit ? AUDIT_SLOT : null;
  }
  const deep = utcDay === 6 && utcHour === 19 && utcMin === 53;
  if (typeof cronOrMs !== 'number' && cronOrMs === '53 19 * * 6') return deep ? DEEP_WEEKLY_SLOT : null;
  if (typeof cronOrMs === 'number' && deep) return DEEP_WEEKLY_SLOT;
  return utcMin === 23 ? SLOT_BY_UTC_HOUR[utcHour] || null : null;
}

export function withScheduleMetadata(target, scheduledTime) {
  const plan = slotIdentity(target.workflow, scheduledTime);
  if (!plan) throw new Error('Dispatch has no planned slot');
  return {...target, inputs: {...target.inputs, scheduled_time: plan.scheduledTime, task_key: plan.key}};
}

export async function dispatchWorkflow(target, env, fetchFn = fetch) {
  if (!target?.workflow) {
    return { dispatched: false, reason: 'no-matching-slot' };
  }
  const token = String(env?.GITHUB_TOKEN || '').trim();
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN secret');
  }
  const owner = String(env?.GITHUB_OWNER || 'qianxu566-debug').trim();
  const repo = String(env?.GITHUB_REPO || 'touxian-ta').trim();
  const ref = String(env?.GITHUB_REF || 'main').trim();

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(target.workflow)}/dispatches`;
  const payload = { ref };
  if (target.inputs && Object.keys(target.inputs).length > 0) {
    payload.inputs = target.inputs;
  }

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'touxianta-cron-dispatcher/1.0',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`GitHub dispatch failed (${res.status}) for ${target.workflow}: ${errBody.slice(0, 300)}`);
  }

  return {
    dispatched: true,
    status: res.status,
    workflow: target.workflow,
    label: target.label,
    inputs: target.inputs || {},
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'touxianta-cron-dispatcher',
        slots: Object.keys(SLOT_BY_UTC_HOUR).length + 3,
      });
    }
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    const work = (async () => {
      const target = resolveDispatchTarget(controller.cron, controller.scheduledTime);
      if (!target) {
        console.warn(
          JSON.stringify({
            event: 'cron_unmatched',
            cron: controller.cron,
            scheduledTime: new Date(controller.scheduledTime).toISOString(),
          })
        );
        return;
      }
      const dispatchTarget = (env?.SCHEDULE_METADATA === 'true' || target === AUDIT_SLOT)
        ? withScheduleMetadata(target, controller.scheduledTime) : target;
      const result = await dispatchWorkflow(dispatchTarget, env);
      console.log(
        JSON.stringify({
          event: 'cron_dispatched',
          cron: controller.cron,
          scheduledTime: new Date(controller.scheduledTime).toISOString(),
          ...result,
        })
      );
    })();
    ctx.waitUntil(work);
    await work;
  },
};
