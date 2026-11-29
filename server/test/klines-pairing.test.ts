import { afterEach, describe, expect, it, vi } from 'vitest';
import { closedRowFromRest, KlineWatcher, parseKlineMessage } from '../src/klines.js';
import { CODE_TTL_MS, Pairing } from '../src/pairing.js';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 29, 10, 0, 0);
const msg = (t: number, c: string, x: boolean) => JSON.stringify({ e: 'kline', k: { t, T: t + M - 1, c, x } });

describe('kline stream parsing', () => {
  it('k.x=true → closed bar from the WS', () => {
    expect(parseKlineMessage(msg(T0, '59328.9', true))).toEqual({
      tick: { price: 59328.9, openTime: T0, closeTime: T0 + M - 1, closed: true },
      bar: { openTime: T0, close: 59328.9, source: 'ws' },
    });
  });
  it('a NaN / non-integer bar id is dropped before it can key a decision', () => {
    expect(parseKlineMessage(JSON.stringify({ e: 'kline', k: { t: 'x', T: T0 + M - 1, c: '59000', x: true } }))).toBeNull();
    expect(parseKlineMessage(JSON.stringify({ e: 'kline', k: { t: T0 + 0.5, T: T0 + M - 1, c: '59000', x: true } }))).toBeNull();
    expect(parseKlineMessage(JSON.stringify({ e: 'kline', k: { c: '59000', x: true } }))).toBeNull();
  });
  it('open bar → tick only; junk → null', () => {
    expect(parseKlineMessage(msg(T0, '1', false))!.bar).toBeNull();
    expect(parseKlineMessage('nope')).toBeNull();
    expect(parseKlineMessage('{"e":"trade"}')).toBeNull();
  });
  it('REST fallback picks the closed row for that bar only after its boundary', () => {
    const rows = [[T0, '1', '2', '0.5', '59340.1'], [T0 + M, '1', '2', '0.5', '59341.0']];
    expect(closedRowFromRest(rows, T0, '1m', T0 + M + 3000)).toEqual({ openTime: T0, close: 59340.1, source: 'rest' });
    expect(closedRowFromRest(rows, T0 + M, '1m', T0 + M + 3000)).toBeNull(); // still open
  });
});

describe('KlineWatcher', () => {
  afterEach(() => vi.useRealTimers());
  const noWs = () => ({ on: () => undefined, close: () => undefined });

  it('emits each bar once even when k.x and the REST row both arrive', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: '59000', T: T0 + 1000 }, { p: '59340.1', T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: unknown[] = [];
    w.on('close', (b) => closes.push(b));
    w.onMessage(msg(T0, '59340.1', true));
    await w.fallbackFor(T0);
    expect(closes).toHaveLength(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(w.fallbacks).toBe(0);
  });
  it('no k.x → the last aggTrade before the boundary decides, after two consecutive equal reads', async () => {
    vi.useFakeTimers();
    const replies = ['59213.5', '59199.1', '59199.1'];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: '59000', T: T0 + 1000 }, { p: replies.shift() ?? '59199.1', T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: any[] = [];
    w.on('close', (b) => closes.push(b));
    const p = w.fallbackFor(T0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toEqual({ openTime: T0, close: 59199.1, source: 'rest' });
    expect(closes).toEqual([{ openTime: T0, close: 59199.1, source: 'rest' }]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const url = String((fetchImpl as any).mock.calls[0][0]);
    expect(url).toContain('/fapi/v1/aggTrades?symbol=BTCUSDT');
    expect(url).toContain(`endTime=${T0 + M - 1}`);
    expect(w.fallbacks).toBe(1);
  });
  it('k.x arriving during the REST reads wins; REST never emits', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: '59000', T: T0 + 1000 }, { p: '1', T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: any[] = [];
    w.on('close', (b) => closes.push(b));
    const p = w.fallbackFor(T0);
    await vi.advanceTimersByTimeAsync(500);
    w.onMessage(msg(T0, '59340.1', true));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await p).toBeNull();
    expect(closes).toEqual([{ openTime: T0, close: 59340.1, source: 'ws' }]);
  });
  it('a late k.x that disagrees with the REST-decided close is reported, never re-emitted', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: '59199.1', T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: any[] = [];
    const late: any[] = [];
    w.on('close', (b) => closes.push(b));
    w.on('late-kx', (m) => late.push(m));
    const p = w.fallbackFor(T0);
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    w.onMessage(msg(T0, '59205.0', true)); // disagrees
    w.onMessage(msg(T0, '59199.1', true)); // agrees: silent
    expect(closes).toEqual([{ openTime: T0, close: 59199.1, source: 'rest' }]);
    expect(late).toEqual([{ openTime: T0, restClose: 59199.1, kxClose: 59205 }]);
  });
  it('a hung REST request is aborted after 3 s and the bar ends as missed, never decided on a guess', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn((_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_res, rej) => {
      if (init?.signal) signals.push(init.signal);
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    })) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: any[] = [];
    const missed: any[] = [];
    w.on('close', (b) => closes.push(b));
    w.on('missed', (m) => missed.push(m));
    const p = w.fallbackFor(T0);
    await vi.advanceTimersByTimeAsync(2900);
    expect(signals[0]!.aborted).toBe(false); // still inside the 3 s budget
    await vi.advanceTimersByTimeAsync(200);
    expect(signals[0]!.aborted).toBe(true); // aborted at 3 s, not later
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await p).toBeNull();
    expect(closes).toEqual([]);
    expect(missed).toHaveLength(1);
    expect(missed[0].openTime).toBe(T0);
    expect(missed[0].reads.every((r: { close: number | null }) => r.close === null)).toBe(true);
    expect(w.fallbacks).toBe(0);
  });
  it('REST reads that never agree twice in a row end as missed', async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: String(59000 + n++), T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => T0 + M + 3000, fetchImpl, wsFactory: noWs });
    const closes: any[] = [];
    let missed = 0;
    w.on('close', (b) => closes.push(b));
    w.on('missed', () => missed++);
    const p = w.fallbackFor(T0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await p).toBeNull();
    expect(closes).toEqual([]);
    expect(missed).toBe(1);
  });
  it('a quiet bar widens the window; a truncated page (1,000 trades) continues from the last trade', async () => {
    const pages = [
      [],
      Array.from({ length: 1000 }, (_, i) => ({ p: String(59_000 + i), T: T0 + i })),
      [{ p: '59500.5', T: T0 + 2000 }],
    ];
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify(pages.shift() ?? []));
    }) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1h', now: () => T0 + 3_600_000 + 3000, fetchImpl, wsFactory: noWs });
    expect(await w.lastTradeBefore(T0 + 3_600_000, T0)).toBe(59500.5);
    expect(urls[0]).toContain(`startTime=${T0 + 3_600_000 - 60_000}`);
    expect(urls[1]).toContain(`startTime=${T0 + 3_600_000 - 600_000}`);
    expect(urls[2]).toContain(`startTime=${T0 + 999}`);
  });
  it('schedules the REST check at boundary + 3 s', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 30_000);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ p: '59000', T: T0 + 1000 }, { p: '59340.1', T: T0 + 59_000 }]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => Date.now(), fetchImpl, disableWs: true });
    w.start();
    await vi.advanceTimersByTimeAsync(M - 30_000 + 2_999);
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    w.stop();
  });
});

describe('pairing', () => {
  it('code is 6 digits, single use, token is 128-bit and verifies', () => {
    const p = new Pairing([]);
    const c = p.issue();
    expect(c).toMatch(/^\d{6}$/);
    const r = p.redeem(c);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.token).toMatch(/^[0-9a-f]{32}$/);
    expect(p.verify(r.token)).toBe(true);
    expect(p.redeem(c)).toEqual({ ok: false, reason: 'invalid' });
    expect(p.verify('0'.repeat(32))).toBe(false);
    expect(p.verify(undefined)).toBe(false);
  });
  it('expires after 5 minutes', () => {
    let now = 1_000;
    const p = new Pairing([], () => {}, () => now);
    const c = p.issue();
    now += CODE_TTL_MS;
    expect(p.redeem(c)).toEqual({ ok: false, reason: 'expired' });
  });
  it('≤ 5 attempts per minute, even with the right code on the 6th', () => {
    let now = 1_000;
    const p = new Pairing([], () => {}, () => now);
    const c = p.issue();
    for (let i = 0; i < 5; i++) expect(p.redeem('000000' === c ? '111111' : '000000').ok).toBe(false);
    expect(p.redeem(c)).toEqual({ ok: false, reason: 'rate-limited' });
    now += 60_001;
    expect(p.redeem(c).ok).toBe(true);
  });
  it('stores only token hashes', () => {
    const hashes: string[] = [];
    const p = new Pairing(hashes);
    const r = p.redeem(p.issue());
    if (!r.ok) throw new Error();
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).not.toContain(r.token);
  });
});

describe('arch review: fallback chain and pairing', () => {
  afterEach(() => vi.useRealTimers());
  const noWs = () => ({ on: () => undefined, close: () => undefined });
  it('the widest window starts at the bar open (its first second included) and stays under the 1 h endpoint limit', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify(urls.length === 3 ? [{ p: '59001.5', T: T0 + 500 }] : []));
    }) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1h', now: () => T0 + 3_600_000 + 3000, fetchImpl, wsFactory: noWs });
    expect(await w.lastTradeBefore(T0 + 3_600_000, T0)).toBe(59001.5); // the only trade sat in the first second
    const u = new URL(urls[2]!);
    expect(Number(u.searchParams.get('startTime'))).toBe(T0);
    expect(Number(u.searchParams.get('endTime')) - Number(u.searchParams.get('startTime'))).toBeLessThan(3_600_000);
  });
  it('a busy window still truncated after 5 pages gives up instead of re-reading from further back', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ p: String(59_000 + i), T: T0 + 3_000_000 + urls.length * 1000 + i }))));
    }) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1h', now: () => T0 + 3_600_000 + 3000, fetchImpl, wsFactory: noWs });
    expect(await w.lastTradeBefore(T0 + 3_600_000, T0)).toBeNull();
    expect(urls).toHaveLength(5); // was 15: two wider spans re-read the same busy tail
  });
  it('a check that overruns a bar never skips the next bar in silence', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 30_000);
    let first = true;
    const fetchImpl = (async () => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 70_000)); // a hung REST call that ignores the abort
      }
      return new Response(JSON.stringify([]));
    }) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => Date.now(), fetchImpl, wsFactory: noWs, disableWs: true });
    const missed: number[] = [];
    w.on('missed', (m) => missed.push(m.openTime));
    w.start();
    await vi.advanceTimersByTimeAsync(400_000);
    w.stop();
    // every bar from the first checked one onward is accounted for (missed: no k.x, no REST trade), none skipped
    const firstChecked = T0;
    const expected = Array.from({ length: 5 }, (_, i) => firstChecked + i * M);
    expect(missed.slice(0, 5)).toEqual(expected);
  });
  it('an overrun longer than several bars reports every skipped bar, the most recent included', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 30_000);
    let first = true;
    const fetchImpl = (async () => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 300_000)); // five bars of a hung call
      }
      return new Response(JSON.stringify([]));
    }) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => Date.now(), fetchImpl, wsFactory: noWs, disableWs: true });
    const missed: number[] = [];
    w.on('missed', (m) => missed.push(m.openTime));
    w.start();
    await vi.advanceTimersByTimeAsync(600_000);
    w.stop();
    const uniq = [...new Set(missed)].sort((a, b) => a - b);
    expect(uniq.length).toBeGreaterThanOrEqual(8);
    for (let i = 1; i < uniq.length; i++) expect(uniq[i]! - uniq[i - 1]!).toBe(M); // contiguous: no bar skipped
  });
  it('a listener that throws (disk full) never becomes an unhandled rejection that ends the chain', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 30_000);
    const fetchImpl = (async () => new Response(JSON.stringify([]))) as unknown as typeof fetch;
    const w = new KlineWatcher({ symbol: 'BTCUSDT', interval: '1m', now: () => Date.now(), fetchImpl, wsFactory: noWs, disableWs: true });
    let calls = 0;
    w.on('missed', () => {
      calls++;
      throw new Error('ENOSPC');
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    w.start();
    await vi.advanceTimersByTimeAsync(200_000);
    w.stop();
    await Promise.resolve();
    process.off('unhandledRejection', onUnhandled);
    expect(calls).toBeGreaterThanOrEqual(2); // the chain kept checking bar after bar
    expect(unhandled).toEqual([]);
  });
  it('a fresh code gets a fresh attempt window (a fumbled pairing is not locked for a minute)', () => {
    let now = 1_000;
    const p = new Pairing([], () => {}, () => now);
    p.issue();
    for (let i = 0; i < 5; i++) p.redeem('');
    const c = p.issue();
    expect(p.redeem(c).ok).toBe(true);
  });
  it('revokeAll: every paired token stops working', () => {
    let saved = 0;
    const p = new Pairing([], () => saved++, () => 1_000);
    const t1 = (p.redeem(p.issue()) as { token: string }).token;
    const t2 = (p.redeem(p.issue()) as { token: string }).token;
    expect(p.verify(t1) && p.verify(t2)).toBe(true);
    expect(p.revokeAll()).toBe(2);
    expect(p.verify(t1) || p.verify(t2)).toBe(false);
    expect(saved).toBe(3);
  });
});
