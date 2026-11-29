import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloseCallService } from '../src/service.js';
import { Store } from '../src/store.js';
import { FakeExchange, FakeWatcher } from './fakes.js';
import type { Interval } from '../src/engine.js';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 29, 10, 0, 0);

let x: FakeExchange;
let svc: CloseCallService;
let watcher: FakeWatcher;

async function boot(interval: Interval = '1m') {
  x = new FakeExchange();
  const store = new Store(':memory:');
  store.state.prefs.interval = interval;
  svc = new CloseCallService({
    exchange: x,
    store,
    watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)),
    pollMs: 10_000_000,
    frameMs: 250,
  });
  await svc.start();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0 + 10_000);
});
afterEach(() => {
  svc?.stop();
  vi.useRealTimers();
});

describe('service — the moment', () => {
  it('one gesture arms with the smart default (Last 1H low preset for a long)', async () => {
    await boot();
    const r = await svc.arm({ via: 'long-press' });
    expect(r.ok).toBe(true);
    expect(svc.rule!.line).toBe(58_800); // FakeExchange.klines closed row low
    expect(svc.store.state.log.at(-1)!.text).toBe('Armed | 1m DEMO < 58,800');
  });
  it('the last line the user set wins over the preset', async () => {
    await boot();
    await svc.poll();
    svc.setPrefs({ line: 59_350 });
    await svc.arm({ via: 'menu' });
    expect(svc.rule!.line).toBe(59_350);
  });
  it('all arm paths are idempotent: a second arm returns the same rule, one stop placed', async () => {
    await boot();
    const a = await svc.arm({ via: 'long-press', line: 59_350 });
    const b = await svc.arm({ via: 'menu', line: 1 });
    expect(b).toMatchObject({ ok: true, already: true });
    expect(a.ok && b.ok && a.rule.id === b.rule.id).toBe(true);
    expect(x.count('placeDisasterStop')).toBe(1);
  });
  it('breach, no veto → waits for boundary + grace, then one reduce-only close', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 437); // k.x arrives 437 ms after the boundary
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.count('reduceOnlyClose')).toBe(0); // not before the grace ends
    await vi.advanceTimersByTimeAsync(600);
    expect(x.count('reduceOnlyClose')).toBe(1);
    watcher.close({ openTime: T0, close: 59_340, source: 'rest' }); // REST row for the same bar
    await vi.advanceTimersByTimeAsync(10);
    expect(x.count('reduceOnlyClose')).toBe(1);
    expect(svc.activity).toMatchObject({ kind: 'result', outcome: 'closed' });
    expect(svc.store.state.log.at(-1)!.text).toBe('Closed 0.002 BTC | fill 59,150');
    expect(svc.rule).toBeNull();
  });
  it('glasses veto inside the window → Vetoed, no order, rule stays armed', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + 50_000);
    expect(svc.veto('glasses').ok).toBe(true);
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(0);
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(svc.store.state.log.at(-1)!.text).toBe('Vetoed | stop still on exchange');
    expect(svc.rule).not.toBeNull();
  });
  it('a tap at 0:00 (inside the grace) still lands; one after the grace is too late', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 999);
    expect(svc.veto('glasses').ok).toBe(true);
    vi.setSystemTime(T0 + 2 * M + 1_000);
    expect(svc.veto('glasses', T0 + M)).toMatchObject({ ok: false, reason: 'too-late', text: 'too late | closing' });
  });
  it('phone fallback veto = the glasses path (same grace)', async () => {
    await boot();
    await svc.arm({ via: 'phone', line: 59_350 });
    vi.setSystemTime(T0 + M + 999);
    expect(svc.veto('phone').ok).toBe(true);
    expect(svc.veto('glasses')).toMatchObject({ ok: false, reason: 'already-vetoed' });
  });
  it('a click while the close is in flight → too late | closing', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    let release!: () => void;
    x.closeQ.push(() => new Promise((res) => (release = () => res(x.fill(`cc-${svc.rule!.id}-${T0}`, 0.002)))));
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(0);
    expect(svc.activity.kind).toBe('closing');
    expect(svc.veto('glasses')).toMatchObject({ ok: false, reason: 'too-late', text: 'too late | closing' });
    x.amt = 0;
    release();
    await vi.advanceTimersByTimeAsync(0);
  });
  it('right side at the close → Bar closed above | holding', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 1_500);
    watcher.close({ openTime: T0, close: 59_360, source: 'ws' });
    await vi.advanceTimersByTimeAsync(0);
    expect(svc.store.state.log.at(-1)!.text).toBe('Bar closed above | holding');
  });
  it('reconnect mid-window: GET /api/state carries the countdown (boundary, serverNow, grace)', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + 47_000);
    watcher.tick(59_340);
    const s = await svc.snapshot();
    expect(s.frame.phase).toMatchObject({ kind: 'countdown', secsLeft: 13, boundary: T0 + M, barOpenTime: T0 });
    expect(s.serverNow).toBe(T0 + 47_000);
    expect(s.graceMs).toBe(1000);
    expect(s.frame).toMatchObject({ price: 59_340, line: 59_350, relation: 'BELOW', priceStale: false });
    vi.setSystemTime(T0 + 53_000); // 6 s without a tick
    expect(svc.frameData()).toMatchObject({ relation: null, priceStale: true });
  });
  it('pushes a frame every countdown second', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const frames: any[] = [];
    svc.on('frame', (f) => frames.push(f));
    vi.setSystemTime(T0 + 40_000);
    await vi.advanceTimersByTimeAsync(5_000);
    const secs = frames.filter((f) => f.phase?.kind === 'countdown').map((f) => f.phase.secsLeft);
    expect(secs.slice(0, 5)).toEqual([20, 19, 18, 17, 16]);
  });
  it('position gone (15 s poll) → auto-disarm: closed elsewhere, stop cancelled', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.amt = 0;
    await svc.poll();
    // one flat read never strips protection: rule and stop stay until a second consecutive flat read
    expect(svc.rule).not.toBeNull();
    expect(x.count('cancelDisasterStop')).toBe(0);
    await svc.poll();
    expect(svc.rule).toBeNull();
    expect(svc.store.state.log.at(-1)!.text).toBe('Position closed elsewhere | disarmed');
    expect(x.count('cancelDisasterStop')).toBe(1);
  });
  it('position flipped (poll) → disarm', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.amt = -0.002;
    await svc.poll();
    expect(svc.store.state.log.at(-1)!.text).toBe('Position flipped | disarmed');
  });
  it('disarm removes the exchange stop and says so', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    await svc.disarm('menu');
    expect(svc.store.state.log.at(-1)!.text).toBe('Disarmed | no stop on exchange');
    expect(x.count('cancelDisasterStop')).toBe(1);
  });
  it('restart neither double-fires nor forgets (decided bars persist)', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const saved = JSON.parse(JSON.stringify(svc.store.state));
    vi.setSystemTime(T0 + M + 1_000);
    svc.rule!.decided[String(T0)] = 'fire';
    saved.rule.decided[String(T0)] = 'fire';
    svc.stop();
    const store2 = new Store(':memory:');
    store2.state = saved;
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(svc2.rule).not.toBeNull();
    watcher.close({ openTime: T0, close: 59_000, source: 'ws' });
    await vi.advanceTimersByTimeAsync(10);
    expect(x.count('reduceOnlyClose')).toBe(0);
    svc2.stop();
  });
  it('arm refused with no position and when the stop is refused', async () => {
    await boot();
    x.amt = 0;
    expect(await svc.arm({ via: 'long-press' })).toMatchObject({ ok: false, message: 'No position | nothing to arm' });
    x.amt = 0.002;
    x.stopQ.push(new (await import('../src/binance.js')).DisasterStopError('x', [], -2021));
    expect(await svc.arm({ via: 'long-press', line: 59_350 })).toMatchObject({ ok: false, message: 'NOT armed | stop refused', code: -2021 });
    expect(svc.rule).toBeNull();
  });
});

describe('decision audit', () => {
  it('re-reads the settled row 65 s after the boundary and logs whether it agrees', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.klines = async () => [[T0, '', '', '', '59351'], [T0 + M, '', '', '', '1']];
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(63_000);
    expect(svc.store.state.log.some((e) => e.kind === 'audit')).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    const audit = svc.store.state.log.find((e) => e.kind === 'audit')!;
    expect(audit.text).toBe('audit | settled close disagrees');
    expect(audit.data).toMatchObject({ kxClose: 59_340, settledClose: 59_351, equal: false, sameDecision: false, action: 'fire' });
  });
});

describe('missed bar', () => {
  it('no k.x and no settled REST row → explicit "No close data", no order, rule stays armed', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 40_000);
    watcher.emit('missed', { openTime: T0 });
    expect(svc.store.state.log.at(-1)!.text).toBe('No close data | stop on Binance');
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(svc.rule).not.toBeNull();
    watcher.close({ openTime: T0, close: 1, source: 'ws' }); // a late k.x can't fire a missed bar
    await vi.advanceTimersByTimeAsync(10);
    expect(x.count('reduceOnlyClose')).toBe(0);
  });
});

describe('round-1 QA fixes', () => {
  it('a veto keyed to a wrong / NaN bar is refused, never acknowledged', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + 50_000);
    expect(svc.veto('glasses', NaN)).toMatchObject({ ok: false, reason: 'bad-bar' });
    expect(svc.veto('glasses', T0 + 1)).toMatchObject({ ok: false, reason: 'bad-bar' });
    expect(svc.veto('glasses', T0 - M)).toMatchObject({ ok: false, reason: 'too-late' }); // an old bar: too late, never acknowledged
    expect(svc.veto('glasses', T0).ok).toBe(true);
  });
  it('crash between "decided: fire" and the outcome → the close is resumed on start with the same client id', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const saved = JSON.parse(JSON.stringify(svc.store.state));
    const cid = `cc-${saved.rule.id}-${T0}`;
    saved.rule.decided[String(T0)] = 'fire';
    saved.pendingFire = { ruleId: saved.rule.id, barOpenTime: T0, clientOrderId: cid, close: 59_340, source: 'ws', at: T0 + M + 1_000 };
    svc.stop();
    vi.setSystemTime(T0 + M + 5_000);
    const store2 = new Store(':memory:');
    store2.state = saved;
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(x.calls.filter((c) => c.m === 'reduceOnlyClose').map((c) => c.args[3])).toEqual([cid]);
    expect(store2.state.pendingFire).toBeNull();
    expect(store2.state.log.some((e) => e.kind === 'resume')).toBe(true);
    expect(svc2.activity).toMatchObject({ kind: 'result', outcome: 'closed' });
    svc2.stop();
  });
  it('an order-path throw never leaves the service stuck in "closing"', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.closeQ.push(() => {
      throw new Error('boom');
    });
    x.queryQ.push(new Error('q1'), new Error('q2'), new Error('q3'));
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(svc.activity.kind).not.toBe('closing');
    expect(svc.store.state.log.at(-1)!.text).toBe('NOT closed | stop on Binance');
    expect(svc.rule).not.toBeNull(); // stop still live → rule stays on record
  });
  it('two simultaneous arms (long press + phone) place ONE stop', async () => {
    await boot();
    const [a, b] = await Promise.all([svc.arm({ via: 'long-press', line: 59_350 }), svc.arm({ via: 'phone', line: 59_350 })]);
    expect(a.ok && b.ok && a.rule.id === b.rule.id).toBe(true);
    expect(b).toMatchObject({ already: true });
    expect(x.count('placeDisasterStop')).toBe(1);
  });
  it('auto-disarm whose stop cancel fails keeps an orphan record and retries it on the next poll', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.amt = 0;
    await svc.poll(); // first flat read: counted, nothing cancelled
    x.cancelQ.push(new Error('net'));
    await svc.poll();
    expect(svc.rule).toBeNull();
    // the same poll already retried once (cancel queue now default OK) → cleared
    expect(svc.store.state.orphanStops).toHaveLength(0);
    expect(svc.store.state.log.some((e) => e.kind === 'orphan-cleared')).toBe(true);
  });
  it('dust keeps the stop while the position is open, clears it once flat', async () => {
    await boot();
    x.filters.minQty = 0.001;
    await svc.arm({ via: 'long-press', line: 59_350 });
    const cid = `cc-${svc.rule!.id}-${T0}`;
    x.closeQ.push(() => {
      x.amt = 0.0005;
      return x.fill(cid, 0.0015, 'PARTIALLY_FILLED');
    });
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(50);
    expect(svc.store.state.log.some((e) => e.text === 'Dust left | stop on Binance')).toBe(true);
    await svc.poll();
    expect(svc.store.state.orphanStops).toHaveLength(1);
    expect(x.count('cancelDisasterStop')).toBe(0);
    x.amt = 0;
    await svc.poll();
    expect(svc.store.state.orphanStops).toHaveLength(0);
    expect(x.count('cancelDisasterStop')).toBe(1);
  });
  it('a missing exchange stop is re-placed; refused → "Stop missing on Binance | disarm, then arm"', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    (x as any).stopIsLive = async () => false;
    await svc.checkStop();
    expect(x.count('placeDisasterStop')).toBe(1); // one miss may be listing lag: no second stop yet
    await svc.checkStop();
    expect(x.count('placeDisasterStop')).toBe(2);
    expect(svc.store.state.orphanStops.map((o) => o.reason)).toEqual(['replaced-missing-stop']);
    expect(svc.store.state.log.at(-1)!.text).toBe('Stop was missing | re-placed on Binance');
    x.stopQ.push(new Error('refused'));
    await svc.checkStop();
    await svc.checkStop();
    expect(svc.store.state.log.at(-1)!.text).toBe('Stop missing on Binance | disarm, then arm');
  });
  it('REST-decided bars are audited too', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.klines = async () => [[T0, '', '', '', '59360']];
    vi.setSystemTime(T0 + M + 5_000);
    watcher.close({ openTime: T0, close: 59_360, source: 'rest' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(svc.store.state.log.some((e) => e.kind === 'audit')).toBe(true);
  });
  it('a bar that closed while the watcher was down is caught up via the fallback', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const calls: number[] = [];
    vi.setSystemTime(T0 + M + 10_000);
    (watcher as any).fallbackFor = async (o: number) => {
      calls.push(o);
      return null;
    };
    watcher.emit('reconnected');
    expect(calls).toEqual([T0]);
  });
  it('armed snapshot does not wait on the preset klines call', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    let hit = 0;
    x.klines = async () => {
      hit++;
      return [];
    };
    await svc.snapshot();
    expect(hit).toBe(0);
  });
});

describe('round-2 QA fixes', () => {
  async function crashWith(pf: Record<string, unknown>) {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const saved = JSON.parse(JSON.stringify(svc.store.state));
    saved.rule.decided[String(T0)] = 'fire';
    saved.pendingFire = { ruleId: saved.rule.id, barOpenTime: T0, clientOrderId: `cc-${saved.rule.id}-${T0}`, close: 59_340, source: 'ws', ...pf };
    svc.stop();
    vi.setSystemTime(T0 + M + 5_000);
    const store2 = new Store(':memory:');
    store2.state = saved;
    return { saved, store2 };
  }
  it('resume when the order already filled before the crash → closed from the exchange record, no re-send', async () => {
    const { saved, store2 } = await crashWith({ at: T0 + M + 1_000 });
    const cid = `cc-${saved.rule.id}-${T0}`;
    x.fill(cid, 0.002, 'FILLED', 59_150);
    x.amt = 0;
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(svc2.activity).toMatchObject({ kind: 'result', outcome: 'closed' });
    expect(store2.state.log.some((e) => e.text === 'Closed 0.002 BTC | fill 59,150')).toBe(true);
    svc2.stop();
  });
  it('resume: order filled but a remainder is still open → NOT closed, rule and stop kept, no re-send', async () => {
    const { saved, store2 } = await crashWith({ at: T0 + M + 1_000 });
    x.fill(`cc-${saved.rule.id}-${T0}`, 0.001, 'PARTIALLY_FILLED', 59_150);
    x.amt = 0.001;
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(x.count('cancelDisasterStop')).toBe(0);
    expect(svc2.activity).toMatchObject({ kind: 'result', outcome: 'not-closed' });
    expect(svc2.rule).not.toBeNull();
    svc2.stop();
  });
  it('resume: order filled but the position is unreadable → NOT closed, rule kept', async () => {
    const { saved, store2 } = await crashWith({ at: T0 + M + 1_000 });
    x.fill(`cc-${saved.rule.id}-${T0}`, 0.002, 'FILLED', 59_150);
    x.positionQ.push(new Error('net'), new Error('net'));
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(svc2.activity).toMatchObject({ kind: 'result', outcome: 'not-closed' });
    expect(svc2.rule).not.toBeNull();
    svc2.stop();
  });
  it('a pending fire older than 10 minutes is not acted on blind', async () => {
    const { store2 } = await crashWith({ at: T0 - 20 * M });
    const svc2 = new CloseCallService({ exchange: x, store: store2, watcherFactory: (s, i) => (watcher = new FakeWatcher(s, i)), pollMs: 1e9 });
    await svc2.start();
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(store2.state.log.some((e) => e.text === 'Close not confirmed | check Binance')).toBe(true);
    expect(svc2.rule).not.toBeNull();
    svc2.stop();
  });
  it('a failing disk write still sends the close (idempotent by client id)', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const save = svc.store.save.bind(svc.store);
    let fail = true;
    svc.store.save = () => {
      if (fail) {
        fail = false;
        throw new Error('ENOSPC');
      }
      save();
    };
    vi.setSystemTime(T0 + M + 1_000);
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(10);
    expect(x.count('reduceOnlyClose')).toBe(1);
  });
  it('an orphan on another symbol is kept while its position is unknown', async () => {
    await boot();
    svc.store.state.orphanStops.push({ symbol: 'ETHUSDT', stop: { endpoint: 'algoOrder', clientId: 'x', stopPrice: 1 }, reason: 'dust', keepWhileOpen: true, since: 0 });
    await svc.poll(); // polls BTCUSDT
    expect(svc.store.state.orphanStops).toHaveLength(1);
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
});

describe('arch review fixes', () => {
  it('a single flat read between open reads never disarms (two consecutive flat reads needed)', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const open = x.amt;
    x.amt = 0;
    await svc.poll();
    x.amt = open;
    await svc.poll();
    x.amt = 0;
    await svc.poll();
    expect(svc.rule).not.toBeNull();
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
  it('an unreadable position never disarms', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    x.positionQ.push(new Error('positionRisk: no one-way BTCUSDT row with a numeric positionAmt'), new Error('net'));
    await svc.poll();
    await svc.poll();
    expect(svc.rule).not.toBeNull();
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
  it('checkStop reads the position fresh before re-placing: flat → no replacement, no false "Stop missing"', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    (x as any).stopIsLive = async () => false;
    await svc.checkStop();
    x.amt = 0; // the disaster stop just fired; the cached position (up to 15 s old) still says open
    await svc.checkStop();
    expect(x.count('placeDisasterStop')).toBe(1);
    expect(svc.store.state.log.some((e) => e.kind === 'stop-missing' || e.kind === 'stop-replaced')).toBe(false);
  });
  it('a stop miss counted against an earlier rule does not count against the next one', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    (x as any).stopIsLive = async () => false;
    await svc.checkStop(); // one miss on rule 1
    await svc.disarm('menu');
    await svc.arm({ via: 'long-press', line: 59_350 });
    await svc.checkStop(); // first miss on rule 2: no replacement yet
    expect(x.count('placeDisasterStop')).toBe(2); // the two arms only
  });
  it('back after a multi-bar outage: older undecided bars are reported missed (never fired late), the last one is read', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 }); // armed at T0 + 10 s, 1m bars
    const fallbackFor = vi.fn(async () => null);
    (watcher as any).fallbackFor = fallbackFor;
    vi.setSystemTime(T0 + 4 * 60_000 + 10_000); // three full bars and one more closed while we were away
    watcher.emit('reconnected');
    const missed = svc.store.state.log.filter((e) => e.kind === 'missed').map((e) => (e.data as any).barOpenTime);
    expect(missed).toEqual([T0, T0 + 60_000, T0 + 120_000]);
    expect(fallbackFor).toHaveBeenCalledWith(T0 + 180_000);
    expect(x.count('reduceOnlyClose')).toBe(0);
    watcher.emit('reconnected'); // idempotent: nothing reported twice
    expect(svc.store.state.log.filter((e) => e.kind === 'missed')).toHaveLength(3);
  });
  it('arm whose stop outcome is unknown: NOT armed, and the id goes to the orphan janitor (kept while open, cleared once flat)', async () => {
    await boot();
    (x as any).cancelStopEverywhere = async () => false;
    x.stopQ.push(new (await import('../src/binance.js')).DisasterStopError('net', [], null, true));
    const r = await svc.arm({ via: 'long-press', line: 59_350 });
    expect(r).toMatchObject({ ok: false, reason: 'stop-unknown' });
    expect(svc.rule).toBeNull();
    expect(svc.store.state.orphanStops.map((o) => [o.stop.endpoint, o.reason, o.keepWhileOpen])).toEqual([
      ['order', 'arm-outcome-unknown', true],
      ['algoOrder', 'arm-outcome-unknown', true],
    ]);
    await svc.poll(); // still open: kept
    expect(svc.store.state.orphanStops).toHaveLength(2);
    x.amt = 0;
    await svc.poll(); // flat: removed
    expect(svc.store.state.orphanStops).toHaveLength(0);
  });
  it('a long press reads the position fresh: a position opened a moment ago is armed, not "No position"', async () => {
    await boot();
    svc.store.state.prefs.lines['BTCUSDT:LONG'] = 59_350;
    const open = x.amt;
    x.amt = 0;
    await svc.poll(); // cached: flat
    x.amt = open; // the trader opens a position
    vi.setSystemTime(Date.now() + 3_000);
    const r = await svc.arm({ via: 'long-press' });
    expect(r).toMatchObject({ ok: true });
  });
  it('a close that arrives after boundary + LATE_MS is reported "Too late to act", never sent', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 70_000); // e.g. the laptop slept through the close
    watcher.close({ openTime: T0, close: 59_340, source: 'rest' });
    await vi.advanceTimersByTimeAsync(10);
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(svc.store.state.log.at(-1)!.text).toBe('Too late to act | stop on Binance');
    expect(svc.rule).not.toBeNull();
  });
  it('flat at fire time: the stop is not cancelled on that one read — the janitor removes it once the next read is flat', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    vi.setSystemTime(T0 + M + 437);
    x.amt = 0;
    watcher.close({ openTime: T0, close: 59_340, source: 'ws' });
    await vi.advanceTimersByTimeAsync(600);
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(svc.store.state.log.some((e) => e.kind === 'closed-elsewhere')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await svc.poll();
    expect(svc.store.state.orphanStops).toHaveLength(0);
    expect(x.count('cancelDisasterStop')).toBe(1);
  });
  it('a successful arm releases leftover stops for the symbol (no old-price stop beside the new one)', async () => {
    await boot();
    (x as any).cancelStopEverywhere = async () => false;
    x.stopQ.push(new (await import('../src/binance.js')).DisasterStopError('net', [], null, true));
    await svc.arm({ via: 'long-press', line: 59_350 }); // stop-unknown → 2 orphans kept while open
    expect(svc.store.state.orphanStops).toHaveLength(2);
    const r = await svc.arm({ via: 'long-press', line: 59_350 });
    expect(r).toMatchObject({ ok: true });
    expect(svc.store.state.orphanStops.every((o) => !o.keepWhileOpen)).toBe(true);
    await svc.poll(); // position still open: released orphans are removed anyway
    expect(svc.store.state.orphanStops).toHaveLength(0);
  });
  it('concurrent polls share one position read', async () => {
    await boot();
    await vi.advanceTimersByTimeAsync(0);
    const before = x.count('position');
    await Promise.all([svc.poll(), svc.poll(), svc.poll()]);
    expect(x.count('position') - before).toBe(1);
  });
  it('a disk error while logging a missed bar or a late k.x never throws into the watcher', async () => {
    await boot();
    await svc.arm({ via: 'long-press', line: 59_350 });
    const errors: unknown[] = [];
    svc.on('error', (e) => errors.push(e));
    vi.spyOn(svc.store, 'log').mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    const open = Math.floor(svc.now() / 60_000) * 60_000;
    expect(() => watcher.emit('missed', { openTime: open })).not.toThrow();
    expect(() => watcher.emit('late-kx', { openTime: open, restClose: 1, kxClose: 2 })).not.toThrow();
    expect(errors).toHaveLength(2);
  });
});
