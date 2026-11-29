/**
 * Talks to YOUR Close Call backend — the only origin in the app.json network whitelist. The origin is fixed at build
 * time (VITE_BACKEND_ORIGIN): the Even Realities App blocks any origin not whitelisted, so a user-typed URL can't work.
 * The bearer token from pairing lives in localStorage; no exchange key ever reaches the lens.
 */
export const BACKEND_ORIGIN: string = (import.meta as any).env?.VITE_BACKEND_ORIGIN ?? 'http://localhost:8787';
const TOKEN_KEY = 'closecall.token';

export type Msg = { type: 'state' | 'frame' | 'event' | string; [k: string]: any };

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(t: string | null): void {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable: pairing lasts for this session only */
  }
}

async function call(path: string, body?: unknown): Promise<any> {
  const token = getToken();
  const res = await fetch(BACKEND_ORIGIN + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && path !== '/api/pair') setToken(null);
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

export const api = {
  pair: async (code: string) => {
    const r = await call('/api/pair', { code });
    if (r.token) setToken(r.token);
    return r;
  },
  state: () => call('/api/state'),
  arm: (via: 'long-press' | 'menu' | 'phone', extra: Record<string, unknown> = {}) => call('/api/arm', { via, ...extra }),
  veto: (source: 'glasses' | 'phone', barOpenTime?: number) => call('/api/veto', { source, barOpenTime }),
  cancelVeto: (barOpenTime?: number) => call('/api/veto/cancel', { barOpenTime }),
  disarm: (via: string) => call('/api/disarm', { via }),
  prefs: (p: Record<string, unknown>) => call('/api/prefs', p),
};

/** WS with auto-reconnect; on every (re)connect the server sends a full state first, so a countdown resumes at once. */
export function connect(onMsg: (m: Msg) => void, onStatus: (s: 'open' | 'closed') => void): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let backoff = 500;
  const open = () => {
    const token = getToken();
    if (!token || stopped) return;
    ws = new WebSocket(`${BACKEND_ORIGIN.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      backoff = 500;
      onStatus('open');
    };
    ws.onmessage = (e) => {
      try {
        onMsg(JSON.parse(String(e.data)));
      } catch {
        /* ignore */
      }
    };
    ws.onclose = () => {
      onStatus('closed');
      if (!stopped) setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 8000);
    };
  };
  open();
  return () => {
    stopped = true;
    ws?.close();
  };
}
