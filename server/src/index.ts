import { accountRoute, json } from './auth.ts';
import { emailRoute } from './email.ts';
import { syncRoute } from './sync.ts';
import type { Env } from './types.ts';

const bodyLimit = 128 * 1024;

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body) return {};
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > bodyLimit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode());
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function route(request: Request, env: Env, origin: string | null): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (origin && origin !== env.SITE_ORIGIN) return json({ error: 'forbidden_origin' }, 403);
  if (request.method === 'OPTIONS' && origin === env.SITE_ORIGIN) {
    return new Response(null, {
      status: 204,
      headers: { 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' },
    });
  }
  if (request.method === 'GET' && path === '/v1/health') {
    await env.DB.prepare('SELECT 1').first();
    return json({ ok: true });
  }
  if (path !== '/v1/sync' && !path.startsWith('/v1/account')) return json({ error: 'not_found' }, 404);
  if (origin !== env.SITE_ORIGIN) return json({ error: 'forbidden_origin' }, 403);
  if (!env.AUTH_SECRET || env.AUTH_SECRET.length < 32) return json({ error: 'unavailable' }, 503);
  const input = await readBody(request);
  if (!input) return json({ error: 'invalid_input' }, 400);
  if (path === '/v1/sync') return syncRoute(request, env, input);
  const accountPath = path.slice(3);
  if (/^\/account\/(?:email(?:\/|$)|reset\/email\/)/.test(accountPath)) {
    return emailRoute(request, env, accountPath, input);
  }
  return accountRoute(request, env, accountPath, input);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin');
    let response: Response;
    try {
      response = await route(request, env, origin);
    } catch {
      response = json({ error: 'unavailable' }, 503);
    }
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Vary', 'Origin');
    if (origin && origin === env.SITE_ORIGIN) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Credentials', 'true');
    }
    return response;
  },
};
