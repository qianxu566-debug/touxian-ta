/**
 * Cloudflare Worker Cron Dispatcher for touxian-ta.
 * Replaces drifting/dropped free GitHub Actions `on.schedule` triggers with exact-minute
 * `workflow_dispatch` API calls across 2 Cron Triggers (fits Free Plan 5-trigger limit).
 */

const SLOT_BY_UTC_HOUR = Object.freeze({
  1: { workflow: 'refresh-12h.yml', label: '09:23 CST 刷榜+主库续命', inputs: {} },
  2: { workflow: 'pages.yml', label: '10:23 CST 主库日快照兜底', inputs: { mode: 'daily', only_if_needed: 'true' } },
  5: { workflow: 'refresh-12h.yml', label: '13:23 CST 刷榜+主库续命', inputs: {} },
  9: { workflow: 'refresh-12h.yml', label: '17:23 CST 刷榜+主库续命', inputs: {} },
  11: { workflow: 'debut-radar.yml', label: '19:23 CST 首秀全平台深扫', inputs: { mode: 'full', only_if_needed: 'true' } },
  13: { workflow: 'refresh-12h.yml', label: '21:23 CST 刷榜+主库续命', inputs: {} },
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

export function resolveDispatchTarget(cronOrMs, scheduledTimeMs = Date.now()) {
  if (cronOrMs === '53 19 * * 6') {
    return DEEP_WEEKLY_SLOT;
  }
  const ts = typeof cronOrMs === 'number' ? cronOrMs : scheduledTimeMs;
  const d = new Date(ts);
  const utcDay = d.getUTCDay();
  const utcHour = d.getUTCHours();
  const utcMin = d.getUTCMinutes();
  if (utcDay === 6 && utcHour === 19 && utcMin >= 45) {
    return DEEP_WEEKLY_SLOT;
  }
  return SLOT_BY_UTC_HOUR[utcHour] || null;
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
        slots: Object.keys(SLOT_BY_UTC_HOUR).length + 1,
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
      const result = await dispatchWorkflow(target, env);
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
