import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { assertTestnet, BinanceClient, DisasterStopError, toStep } from '../src/binance.js';

const creds = { apiKey: 'k-test', apiSecret: 's-test' };
type Reply = { status: number; body: unknown } | Error;

function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: URL; method: string; headers: Record<string, string> }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: new URL(url), method: String(init.method), headers: (init.headers ?? {}) as Record<string, string> });
    const r = replies.shift() ?? { status: 200, body: {} };
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('testnet-only guard', () => {
  it('accepts only https://testnet.binancefuture.com', () => {
    expect(() => assertTestnet('https://testnet.binancefuture.com')).not.toThrow();
  });
  it.each(['https://fapi.binance.com', 'https://api.binance.com', 'http://testnet.binancefuture.com', 'https://testnet.binancefuture.com.evil.io', 'not a url'])(
    'refuses %s',
    (u) => {
      expect(() => assertTestnet(u)).toThrow(/Refusing base URL/);
      expect(() => new BinanceClient({ baseUrl: u, creds })).toThrow(/Refusing base URL/);
    },
  );
});

describe('signing', () => {
  it('HMAC-SHA256 over the exact query string, key in X-MBX-APIKEY, never in the URL', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: { dualSidePosition: false } }]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    await bx.isHedgeMode();
    const { url, headers } = calls[0]!;
    expect(headers['X-MBX-APIKEY']).toBe('k-test');
    const sig = url.searchParams.get('signature');
    const qs = url.search.slice(1).replace(/&signature=[0-9a-f]+$/, '');
    expect(sig).toBe(createHmac('sha256', 's-test').update(qs).digest('hex'));
    expect(url.search).not.toContain('k-test');
    expect(url.search).not.toContain('s-test');
  });
});

describe('disaster stop: classic → algo fallback', () => {
  it('-4120 on /fapi/v1/order → /fapi/v1/algoOrder with triggerPrice/clientAlgoId, no quantity/reduceOnly', async () => {
    const { f, calls } = fakeFetch([
      { status: 400, body: { code: -4120, msg: 'Order type not supported for this endpoint. Please use the Algo Order API endpoints instead.' } },
      { status: 200, body: { algoId: 42, clientAlgoId: 'cc-x-ds', algoStatus: 'NEW' } },
    ]);
    const ev: string[] = [];
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: (n) => ev.push(n) });
    const s = await bx.placeDisasterStop('BTCUSDT', 'SELL', '58903.0', 'cc-x-ds');
    expect(s).toMatchObject({ endpoint: 'algoOrder', id: 42, clientId: 'cc-x-ds' });
    expect(s.attempts.map((a) => [a.endpoint, a.ok, a.code])).toEqual([
      ['POST /fapi/v1/order', false, -4120],
      ['POST /fapi/v1/algoOrder', true, undefined],
    ]);
    const algo = calls[1]!.url;
    expect(algo.pathname).toBe('/fapi/v1/algoOrder');
    expect(algo.searchParams.get('algoType')).toBe('CONDITIONAL');
    expect(algo.searchParams.get('triggerPrice')).toBe('58903.0');
    expect(algo.searchParams.get('closePosition')).toBe('true');
    expect(algo.searchParams.get('workingType')).toBe('MARK_PRICE');
    expect(algo.searchParams.has('quantity')).toBe(false);
    expect(algo.searchParams.has('reduceOnly')).toBe(false);
    expect(ev).toEqual(['disaster-stop-classic-refused', 'disaster-stop-algo']);
  });
  it('classic accepted → no algo call', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: { orderId: 9 } }]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    expect((await bx.placeDisasterStop('BTCUSDT', 'SELL', '1', 'c')).endpoint).toBe('order');
    expect(calls).toHaveLength(1);
  });
  it('both refused → DisasterStopError listing both attempts', async () => {
    const { f } = fakeFetch([
      { status: 400, body: { code: -4120, msg: 'x' } },
      { status: 400, body: { code: -2021, msg: 'Order would immediately trigger.' } },
    ]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    const e = await bx.placeDisasterStop('BTCUSDT', 'SELL', '1', 'c').catch((x) => x);
    expect(e).toBeInstanceOf(DisasterStopError);
    expect(e.code).toBe(-2021);
    expect(e.attempts).toHaveLength(2);
  });
  it('network failure on classic → does NOT also place an algo stop (no double stop)', async () => {
    const { f, calls } = fakeFetch([new TypeError('fetch failed')]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    await expect(bx.placeDisasterStop('BTCUSDT', 'SELL', '1', 'c')).rejects.toBeInstanceOf(DisasterStopError);
    expect(calls).toHaveLength(1);
  });
  it('cancel uses the endpoint that placed it; -2011 (auto-cancelled when flat) counts as gone', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: {} },
      { status: 400, body: { code: -2011, msg: 'Unknown order sent.' } },
    ]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    expect(await bx.cancelDisasterStop('BTCUSDT', { endpoint: 'order', clientId: 'a' })).toEqual({ cancelled: true, alreadyGone: false });
    expect(await bx.cancelDisasterStop('BTCUSDT', { endpoint: 'algoOrder', clientId: 'b' })).toEqual({ cancelled: false, alreadyGone: true });
    expect([calls[0]!.method, calls[0]!.url.pathname, calls[0]!.url.searchParams.get('origClientOrderId')]).toEqual(['DELETE', '/fapi/v1/order', 'a']);
    expect([calls[1]!.method, calls[1]!.url.pathname, calls[1]!.url.searchParams.get('clientAlgoId')]).toEqual(['DELETE', '/fapi/v1/algoOrder', 'b']);
  });
});

describe('cancel confirmation', () => {
  it('-2011 while the stop is still listed → throws (a wrong id must not read as "gone")', async () => {
    const { f } = fakeFetch([
      { status: 400, body: { code: -2011, msg: 'Unknown order sent.' } },
      { status: 200, body: [{ clientAlgoId: 'b', algoStatus: 'NEW' }] },
    ]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    await expect(bx.cancelDisasterStop('BTCUSDT', { endpoint: 'algoOrder', clientId: 'b' })).rejects.toMatchObject({ code: -2011 });
  });
  it('timeout on the classic stop POST → outcomeUnknown, so the caller cleans up the id on both endpoints', async () => {
    const { f } = fakeFetch([new TypeError('fetch failed')]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    const e = await bx.placeDisasterStop('BTCUSDT', 'SELL', '1', 'c').catch((x) => x);
    expect(e.outcomeUnknown).toBe(true);
  });
});

describe('orders', () => {
  it('reduce-only close sends reduceOnly=true + RESULT; fill price read back when RESULT omits avgPrice (testnet)', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: { orderId: 5, clientOrderId: 'cc-a-1', status: 'FILLED', executedQty: '0.002', origQty: '0.002', updateTime: 1 } },
      { status: 200, body: { orderId: 5, clientOrderId: 'cc-a-1', status: 'FILLED', executedQty: '0.002', avgPrice: '59206.6', updateTime: 1 } },
    ]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    const o = await bx.reduceOnlyClose('BTCUSDT', 'SELL', '0.002', 'cc-a-1');
    expect(o.avgPrice).toBe(59206.6);
    const q = calls[0]!.url.searchParams;
    expect([q.get('type'), q.get('reduceOnly'), q.get('newOrderRespType'), q.get('newClientOrderId')]).toEqual(['MARKET', 'true', 'RESULT', 'cc-a-1']);
    expect(calls[1]!.url.searchParams.get('origClientOrderId')).toBe('cc-a-1');
  });
  it('queryOrder → null on -2013 (no such order: safe to resend)', async () => {
    const { f } = fakeFetch([{ status: 400, body: { code: -2013, msg: 'Order does not exist.' } }]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    expect(await bx.queryOrder('BTCUSDT', 'x')).toBeNull();
  });
  it('timeouts surface as kind=timeout', async () => {
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))))) as unknown as typeof fetch;
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {}, timeoutMs: 20 });
    await expect(bx.isHedgeMode()).rejects.toMatchObject({ kind: 'timeout' });
  });
  it('toStep floors to the step without float noise', () => {
    expect(toStep(58903.01234, 0.1)).toBe('58903.0');
    expect(toStep(0.0029999, 0.001)).toBe('0.002');
    expect(toStep(0.003, 0.001)).toBe('0.003');
  });
});

describe('positionRisk parsing', () => {
  it('a missing one-way row or a non-numeric amount throws — unknown is never read as flat', async () => {
    const bad = [
      [],
      [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '0.002' }], // hedge rows only: no one-way row
      [{ symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '1' }],
      [{ symbol: 'BTCUSDT', positionSide: 'BOTH' }],
      [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: 'abc' }],
      [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '' }], // Number('') === 0: must not read as flat
      [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '  ' }],
      [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: null }],
      { code: 0 },
    ];
    for (const body of bad) {
      const { f } = fakeFetch([{ status: 200, body }]);
      const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
      await expect(bx.position('BTCUSDT')).rejects.toThrow(/no one-way BTCUSDT row/);
    }
  });
  it('a real "0.000" is still flat', async () => {
    const row = { symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.000', entryPrice: '0.0', markPrice: '59000.1', unRealizedProfit: '0.0' };
    const { f } = fakeFetch([{ status: 200, body: [row] }]);
    const bx = new BinanceClient({ creds, fetchImpl: f, evidence: () => {} });
    expect((await bx.position('BTCUSDT')).positionAmt).toBe(0);
  });
});
