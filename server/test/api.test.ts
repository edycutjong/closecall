import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApi } from '../src/api.js';
import { Pairing } from '../src/pairing.js';
import { CloseCallService } from '../src/service.js';
import { Store } from '../src/store.js';
import { FakeExchange, FakeWatcher } from './fakes.js';

let base = '';
let pairing: Pairing;
let svc: CloseCallService;
let close: () => void;

beforeAll(async () => {
  const store = new Store(':memory:');
  svc = new CloseCallService({ exchange: new FakeExchange(), store, watcherFactory: (s, i) => new FakeWatcher(s, i), pollMs: 1e9 });
  await svc.start();
  pairing = new Pairing(store.state.tokenHashes);
  const { server } = createApi(svc, pairing);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    svc.stop();
    server.close();
  };
});
afterAll(() => close());

const post = (p: string, body: unknown, token?: string) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

describe('API', () => {
  it('health is open and says testnet', async () => {
    const r = await fetch(`${base}/api/health`);
    expect(await r.json()).toMatchObject({ ok: true, testnet: true });
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
  });
  it('every other route needs the bearer token', async () => {
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await post('/api/arm', {})).status).toBe(401);
    expect((await post('/api/veto', {})).status).toBe(401);
    expect((await post('/api/disarm', {})).status).toBe(401);
  });
  it('CORS preflight answers', async () => {
    const r = await fetch(`${base}/api/arm`, { method: 'OPTIONS' });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-headers')).toContain('authorization');
  });
  it('pair → token → state → arm → disarm', async () => {
    const bad = await post('/api/pair', { code: '------' });
    expect(bad.status).toBe(401);
    const code = pairing.issue();
    const { token } = (await (await post('/api/pair', { code })).json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    const s = (await (await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
    expect(s).toMatchObject({ type: 'state', testnet: true, symbol: 'BTCUSDT', graceMs: 1000 });
    const a = await post('/api/arm', { line: 59_350, via: 'phone' }, token);
    expect(a.status).toBe(200);
    expect(((await a.json()) as any).rule.stop.endpoint).toBe('algoOrder');
    const d = await post('/api/disarm', { via: 'phone' }, token);
    expect(((await d.json()) as any).ok).toBe(true);
  });
  it('WS refuses without a valid token and pushes state with one', async () => {
    const wsBase = base.replace('http', 'ws');
    const refused = await new Promise<number | string>((res) => {
      const ws = new WebSocket(`${wsBase}/ws?token=nope`);
      ws.on('unexpected-response', (_q, r) => res(r.statusCode ?? 0));
      ws.on('error', (e) => res(String(e)));
    });
    expect(refused).toBe(401);
    const code = pairing.issue();
    const { token } = (await (await post('/api/pair', { code })).json()) as { token: string };
    const first = await new Promise<any>((res, rej) => {
      const ws = new WebSocket(`${wsBase}/ws?token=${token}`);
      ws.on('message', (m) => {
        res(JSON.parse(String(m)));
        ws.close();
      });
      ws.on('error', rej);
    });
    expect(first).toMatchObject({ type: 'state', testnet: true });
  });
  it('pair/new only from localhost', async () => {
    const r = await post('/api/pair/new', {});
    expect(r.status).toBe(200); // the test client IS localhost
  });
  it('pair/revoke (lost phone): localhost terminal only; every lens token stops working', async () => {
    const { token } = (await (await post('/api/pair', { code: pairing.issue() })).json()) as { token: string };
    const state = () => fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } });
    expect((await state()).status).toBe(200);
    const proxied = await fetch(`${base}/api/pair/revoke`, { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(proxied.status).toBe(403);
    expect((await state()).status).toBe(200);
    const r = await post('/api/pair/revoke', {});
    expect(r.status).toBe(200);
    expect(((await r.json()) as { revoked: number }).revoked).toBeGreaterThanOrEqual(1);
    expect((await state()).status).toBe(401);
  });
});
