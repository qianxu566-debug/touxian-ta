const apiBase = 'https://api.touxianta.top/v1';
export const accountHost = () => location.hostname === 'touxianta.top';

export class AccountError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

async function send(path, { method, body, signal, timeoutMs }) {
  const request = new AbortController();
  const abort = () => request.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(apiBase + path, {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: request.signal,
    });
    const data = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : null;
    if (!response.ok) throw new AccountError(data?.error ?? 'unavailable', response.status);
    if (method === 'GET' && !data) throw new AccountError('unavailable', 502);
    return data;
  } catch (error) {
    if (signal?.aborted || error instanceof AccountError) throw error;
    throw new AccountError(request.signal.aborted ? 'request_timeout' : 'network_error');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

export async function requestAccount(path, { method = 'GET', body, signal, timeoutMs = method === 'GET' ? 8000 : 18000, retryRead = false } = {}) {
  const options = { method, body, signal, timeoutMs };
  try {
    return await send(path, options);
  } catch (error) {
    const temporary = ['request_timeout', 'network_error'].includes(error.code) || [502, 503, 504].includes(error.status);
    if (method !== 'GET' || !retryRead || signal?.aborted || !temporary) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  return send(path, options);
}
