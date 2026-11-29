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
  // Clear only the token this call used: a re-pair may have stored a new one while the request was in flight.
  if (res.status === 401 && path !== '/api/pair' && token && getToken() === token) setToken(null);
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

export type Conn = {
  stop: () => void;
  isOpen: () => boolean;
  /** Send a message with an id and resolve with the server's reply carrying the same id (null on timeout). */
  request: (m: Record<string, unknown>, timeoutMs: number) => Promise<any>;
};

/** WS with auto-reconnect; on every (re)connect the server sends a full state first, so a countdown resumes at once. */
export function connect(onMsg: (m: Msg) => void, onStatus: (s: 'open' | 'closed' | 'unpaired') => void): Conn {
  let ws: WebSocket | null = null;
  let stopped = false;
  let backoff = 500;
  let seq = 0;
  const pending = new Map<string, (v: any) => void>();
  const open = () => {
    const token = getToken();
    if (stopped) return;
    if (!token) return onStatus('unpaired');
    let opened = false;
    ws = new WebSocket(`${BACKEND_ORIGIN.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      opened = true;
      backoff = 500;
      onStatus('open');
    };
    ws.onmessage = (e) => {
      let m: Msg;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (typeof m.id === 'string' && pending.has(m.id)) {
        pending.get(m.id)!(m);
        pending.delete(m.id);
        return;
      }
      onMsg(m);
    };
    ws.onclose = () => {
      if (stopped) return; // a replaced connection must not report "closed" over its successor
      onStatus('closed');
      // Refused before it opened: maybe the token is no longer known (server state reset). One REST call tells us;
      // on 401 call() clears the token and the next open() reports 'unpaired'.
      if (!opened) void call('/api/state').catch(() => undefined);
      for (const [, res] of pending) res(null);
      pending.clear();
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 8000);
    };
  };
  open();
  return {
    stop: () => {
      stopped = true;
      ws?.close();
    },
    isOpen: () => ws?.readyState === 1,
    request: (m, timeoutMs) =>
      new Promise((resolve) => {
        if (!ws || ws.readyState !== 1) return resolve(null);
        const id = `r${++seq}`;
        pending.set(id, resolve);
        setTimeout(() => {
          if (pending.delete(id)) resolve(null);
        }, timeoutMs);
        ws.send(JSON.stringify({ ...m, id }));
      }),
  };
}
