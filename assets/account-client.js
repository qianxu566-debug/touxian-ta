const apiBase = 'https://api.touxianta.top/v1';
export const accountHost = () => location.hostname === 'touxianta.top';

export class AccountError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function requestAccount(path, { method = 'GET', body, signal, timeoutMs = 8000 } = {}) {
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
    return data;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}
