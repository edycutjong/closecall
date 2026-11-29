import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CloseCallService } from './service.js';
import type { Pairing } from './pairing.js';

const MAX_BODY = 4096;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return v && typeof v === 'object' ? v : {};
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  return null;
}

const optNum = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number(v));

/**
 * REST + WS for the lens and the phone page. Every route except POST /api/pair and GET /api/health requires the bearer
 * token; the WS takes it as ?token= (WebViews cannot set headers on a WebSocket). CORS on (the plugin WebView origin).
 */
export function createApi(svc: CloseCallService, pairing: Pairing): { server: Server; wss: WebSocketServer } {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return send(res, 204, {});
      const url = new URL(req.url ?? '/', 'http://x');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, testnet: true, serverNow: svc.now() });
      if (req.method === 'POST' && p === '/api/pair') {
        const body = await readJson(req);
        const r = pairing.redeem(String(body.code ?? ''));
        if (r.ok) {
          svc.store.log('paired', 'Lens paired', {}, svc.now());
          return send(res, 200, { token: r.token });
        }
        return send(res, r.reason === 'rate-limited' ? 429 : 401, { error: r.reason });
      }
      if (req.method === 'POST' && (p === '/api/pair/new' || p === '/api/pair/revoke')) {
        // A fresh code is printed on the server's terminal; only a caller on the same machine may ask for one, or
        // revoke every paired lens (lost phone). Behind a reverse proxy every caller looks like 127.0.0.1: refuse
        // anything forwarded, and browsers (Origin set).
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
        const forwarded = req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip'];
        if (!local || forwarded || req.headers.origin) return send(res, 403, { error: 'localhost terminal only' });
        if (p === '/api/pair/revoke') {
          const revoked = pairing.revokeAll();
          for (const c of wss.clients) c.close(4001, 'revoked'); // open sockets were authorised at upgrade only
          svc.store.log('revoked', `All lens tokens revoked | ${revoked}`, { revoked }, svc.now());
          return send(res, 200, { ok: true, revoked });
        }
        svc.emit('pair-code', pairing.issue());
        return send(res, 200, { ok: true, printedOn: 'server terminal' });
      }
      if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      if (!pairing.verify(bearer(req))) return send(res, 401, { error: 'unauthorized' });

      if (req.method === 'GET' && p === '/api/state') return send(res, 200, await svc.snapshot());
      if (req.method === 'POST') {
        const body = await readJson(req);
        switch (p) {
          case '/api/prefs':
            return send(res, 200, svc.setPrefs({ symbol: body.symbol, interval: body.interval, disasterPct: optNum(body.disasterPct), line: optNum(body.line), side: body.side }));
          case '/api/arm': {
            const via = body.via === 'menu' || body.via === 'phone' ? body.via : 'long-press';
            const r = await svc.arm({ line: optNum(body.line), interval: body.interval, disasterPct: optNum(body.disasterPct), via });
            return send(res, r.ok ? 200 : 409, r);
          }
          case '/api/veto': {
            const source = body.source === 'phone' ? 'phone' : 'glasses';
            const r = svc.veto(source, optNum(body.barOpenTime));
            return send(res, r.ok ? 200 : 409, r);
          }
          case '/api/veto/cancel': {
            const r = svc.cancelVeto(optNum(body.barOpenTime));
            return send(res, r.ok ? 200 : 409, r);
          }
          case '/api/disarm': {
            const r = await svc.disarm(String(body.via ?? 'phone'));
            return send(res, r.ok ? 200 : 409, r);
          }
        }
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, 400, { error: (e as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== '/ws' || !pairing.verify(url.searchParams.get('token'))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const broadcast = (msg: unknown) => {
    const s = JSON.stringify(msg);
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  };
  let statePending = false;
  svc.on('state', () => {
    if (statePending) return;
    statePending = true;
    setTimeout(async () => {
      statePending = false;
      try {
        broadcast(await svc.snapshot());
      } catch {
        /* never an unhandled rejection in the daemon; the next state change or frame retries */
      }
    }, 50);
  });
  svc.on('frame', (f) => broadcast(f));
  svc.on('event', (e) => broadcast({ type: 'event', event: e }));

  wss.on('error', () => {
    /* never fatal: a listener-less 'error' event throws */
  });
  wss.on('connection', async (ws: WebSocket) => {
    // An abrupt client drop / bad frame emits 'error' on the socket; with no listener the EventEmitter throws and the
    // daemon dies. The lens reconnects on its own.
    ws.on('error', () => {});
    try {
      ws.send(JSON.stringify(await svc.snapshot()));
    } catch {
      /* socket gone or snapshot failed: the 250 ms frames and the next state push still reach it */
    }
    ws.on('message', async (raw) => {
      // Lightweight in-band actions so a click doesn't wait on a new HTTP connection.
      try {
        const m = JSON.parse(String(raw));
        if (m.type === 'veto') ws.send(JSON.stringify({ type: 'veto-result', id: m.id, ...svc.veto(m.source === 'phone' ? 'phone' : 'glasses', optNum(m.barOpenTime)) }));
        else if (m.type === 'veto-cancel') ws.send(JSON.stringify({ type: 'veto-cancel-result', id: m.id, ...svc.cancelVeto(optNum(m.barOpenTime)) }));
        else if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: m.id, t: m.t, serverNow: svc.now() }));
      } catch {
        /* ignore malformed */
      }
    });
  });

  return { server, wss };
}
