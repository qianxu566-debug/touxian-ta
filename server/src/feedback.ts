import { Buffer } from 'node:buffer';
import { json, now, verifier } from './auth.ts';
import { sendSiteMail } from './email.ts';
import type { Env } from './types.ts';
import type { Fields } from './auth.ts';

function isJpeg(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(700 * 1024 / 3) || value.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= 5 && bytes.length <= 700 * 1024
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
}

export async function feedbackRoute(request: Request, env: Env, input: Fields): Promise<Response> {
  if (!env.FEEDBACK_TO || !env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error:'email_unavailable' }, 503);
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  const { requestId, images } = input;
  if (!message || message.length > 2000 || typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)
      || !Array.isArray(images) || images.length > 3 || !images.every(isJpeg)) return json({ error:'invalid_input' }, 400);

  const client = verifier(env.AUTH_SECRET, 'feedback-client', request.headers.get('CF-Connecting-IP') ?? '');
  const id = verifier(env.AUTH_SECRET, 'feedback-request', client, requestId);
  const timestamp = now();
  const cutoff = timestamp - 86400;
  const reserved = await env.DB.prepare(`
    INSERT INTO feedback_reservations(id, client_key, created_at)
    SELECT ?, ?, ?
    WHERE (SELECT COUNT(*) FROM feedback_reservations WHERE created_at > ?) < 15
      AND (SELECT COUNT(*) FROM feedback_reservations WHERE client_key = ? AND created_at > ?) < 3
      AND NOT EXISTS (SELECT 1 FROM feedback_reservations WHERE client_key = ? AND created_at > ?)
    ON CONFLICT(id) DO NOTHING
  `).bind(id, client, timestamp, cutoff, client, cutoff, client, timestamp - 60).run();
  if (reserved.meta.changes !== 1) {
    const prior = await env.DB.prepare('SELECT sent FROM feedback_reservations WHERE id = ?').bind(id).first<{ sent: number }>();
    return prior?.sent ? json({ ok:true }, 202) : json({ error:'try_later' }, 429);
  }
  await env.DB.prepare('DELETE FROM feedback_reservations WHERE created_at <= ? AND id <> ?').bind(cutoff, id).run();
  try {
    await sendSiteMail({
      to: [env.FEEDBACK_TO],
      subject: '偷闲獭用户反馈',
      text: message,
      ...(images.length ? { attachments: images.map((content, i) => ({ filename:`截图-${i + 1}.jpg`, content })) } : {}),
    }, env, 'feedback-' + id);
  } catch {
    await env.DB.prepare('DELETE FROM feedback_reservations WHERE id = ? AND sent = 0').bind(id).run();
    return json({ error:'email_unavailable' }, 503);
  }
  await env.DB.prepare('UPDATE feedback_reservations SET sent = 1 WHERE id = ?').bind(id).run();
  return json({ ok:true }, 202);
}
