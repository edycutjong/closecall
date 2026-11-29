import { describe, expect, it } from 'vitest';
import { armRule, executeClose, disarmRule, type ArmedRule } from '../src/actions.js';
import { FakeExchange, exErr, netErr, bothRefused } from './fakes.js';

const BAR = Date.UTC(2026, 10, 29, 10);
const CID = `cc-r1-${BAR}`;

async function armed(x: FakeExchange): Promise<ArmedRule> {
  const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
  if (!r.ok) throw new Error(r.message);
  x.calls = [];
  return r.rule;
}

describe('arm (atomic)', () => {
  it('places the disaster stop beyond the line, records the endpoint that accepted it', async () => {
    const x = new FakeExchange();
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rule.side).toBe('LONG');
    expect(r.rule.stop.endpoint).toBe('algoOrder');
    const [, side, stopPrice] = x.calls.find((c) => c.m === 'placeDisasterStop')!.args as string[];
    expect(side).toBe('SELL');
    expect(stopPrice).toBe('58903.0');
  });
  it('refused when the stop is refused on both endpoints: no rule, no backstop-less arm', async () => {
    const x = new FakeExchange();
    x.stopQ.push(bothRefused());
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r).toMatchObject({ ok: false, reason: 'stop-refused', message: 'NOT armed | stop refused', code: -2021 });
    if (!r.ok) expect(r.attempts).toHaveLength(2);
  });
  it('stop POST outcome unknown → cancels the deterministic id everywhere before reporting NOT armed', async () => {
    const x = new FakeExchange();
    const cleaned: string[] = [];
    (x as any).cancelStopEverywhere = async (_s: string, id: string) => (cleaned.push(id), true);
    x.stopQ.push(new (await import('../src/binance.js')).DisasterStopError('net', [], null, true));
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r.ok).toBe(false);
    expect(cleaned).toEqual(['cc-r1-ds']);
  });
  it('refused in hedge mode before touching the position', async () => {
    const x = new FakeExchange();
    x.hedge = true;
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r).toMatchObject({ ok: false, reason: 'hedge-mode', message: 'Hedge mode | switch to one-way' });
    expect(x.count('placeDisasterStop')).toBe(0);
  });
  it('refused with no position', async () => {
    const x = new FakeExchange();
    x.amt = 0;
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r).toMatchObject({ ok: false, reason: 'no-position', message: 'No position | nothing to arm' });
  });
  it('short position → BUY stop above the line', async () => {
    const x = new FakeExchange();
    x.amt = -0.002;
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 60_000, interval: '1h', disasterPct: 1.5, ruleId: 'r1' });
    expect(r.ok && r.rule.side).toBe('SHORT');
    const [, side, stopPrice] = x.calls.find((c) => c.m === 'placeDisasterStop')!.args as string[];
    expect([side, stopPrice]).toEqual(['BUY', '60900.0']);
  });
});

describe('close — happy path', () => {
  it('reduce-only for the CURRENT size, then cancels the stop once the position reads zero', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.amt = 0.003; // size changed since arm
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'closed', qty: 0.003, clientOrderId: CID, stopCancelled: true });
    expect(x.calls.find((c) => c.m === 'reduceOnlyClose')!.args).toEqual(['BTCUSDT', 'SELL', '0.003', CID]);
    const order = x.calls.map((c) => c.m);
    expect(order.lastIndexOf('position')).toBeLessThan(order.indexOf('cancelDisasterStop'));
  });
});

describe('close — failure path (spec §6)', () => {
  it('error then position zero → "closed by disaster stop", stop cancelled', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(exErr(-2022, 'ReduceOnly Order is rejected.'));
    x.positionQ.push(0.002, 0); // fire-time read, then the post-error re-read
    const o = await executeClose(x, rule, BAR);
    expect(o).toEqual({ kind: 'closed-by-disaster-stop', stopCancelled: true });
    expect(x.count('reduceOnlyClose')).toBe(1);
  });
  it('re-reads the position BEFORE querying the order', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(netErr());
    await executeClose(x, rule, BAR);
    const seq = x.calls.map((c) => c.m);
    const err = seq.indexOf('reduceOnlyClose');
    expect(seq.slice(err + 1, err + 3)).toEqual(['position', 'queryOrder']);
  });
  it('timeout but the order exists on the exchange → no resend', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(() => {
      x.amt = 0.002; // still open at the re-read (fills a moment later)
      throw netErr();
    });
    x.queryQ.push(() => {
      x.amt = 0;
      return x.fill(CID, 0.002);
    });
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'closed', clientOrderId: CID });
    expect(x.count('reduceOnlyClose')).toBe(1);
  });
  it('order unknown to the exchange → retries with the SAME client id, at most 2 retries', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(exErr(-1001), exErr(-1001), exErr(-1001), exErr(-1001));
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'not-closed', code: -1001 });
    const sends = x.calls.filter((c) => c.m === 'reduceOnlyClose');
    expect(sends).toHaveLength(3); // 1 + 2 retries
    expect(new Set(sends.map((s) => s.args[3]))).toEqual(new Set([CID]));
    expect(x.count('queryOrder')).toBe(3); // a query before every retry decision
    expect(x.count('cancelDisasterStop')).toBe(0); // stop stays: position never read zero
  });
  it('never resends blind when the query itself fails', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(netErr());
    x.queryQ.push(netErr(), netErr(), netErr(), netErr(), netErr(), netErr());
    const o = await executeClose(x, rule, BAR);
    expect(o.kind).toBe('not-closed');
    // every send was preceded by a successful "no such order" answer — none here, so only the first send happened
    expect(x.count('reduceOnlyClose')).toBe(1);
  });
  it('partial fill → re-read → remainder closed with the -r id', async () => {
    const x = new FakeExchange();
    x.filters.minQty = 0.001;
    const rule = await armed(x);
    x.amt = 0.005;
    x.closeQ.push(() => {
      x.amt = 0.002;
      return x.fill(CID, 0.003, 'PARTIALLY_FILLED', 59_100);
    });
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'closed', qty: 0.005, clientOrderId: `${CID}-r`, stopCancelled: true });
    expect(x.calls.filter((c) => c.m === 'reduceOnlyClose').map((c) => c.args[2])).toEqual(['0.005', '0.002']);
  });
  it('partial fill below min qty → dust, stop NOT cancelled (closePosition stop covers it)', async () => {
    const x = new FakeExchange();
    x.filters.minQty = 0.001;
    const rule = await armed(x);
    x.closeQ.push(() => {
      x.amt = 0.0005;
      return x.fill(CID, 0.0015, 'PARTIALLY_FILLED');
    });
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'dust', remaining: 0.0005 });
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
  it('partial fill, then the disaster stop flattens it → success, stop cancelled', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(() => {
      x.amt = 0;
      return x.fill(CID, 0.001, 'PARTIALLY_FILLED');
    });
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'closed', stopCancelled: true });
    expect(x.count('reduceOnlyClose')).toBe(1);
  });
  it('position already flat at fire time → closed elsewhere, no order', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.amt = 0;
    // one flat read does not strip the stop here: the service hands it to the orphan janitor (cancelled once flat again)
    expect(await executeClose(x, rule, BAR)).toEqual({ kind: 'closed-elsewhere', stopCancelled: false });
    expect(x.count('reduceOnlyClose')).toBe(0);
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
  it('position flipped since arm → disarm, no order', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.amt = -0.002;
    expect(await executeClose(x, rule, BAR)).toEqual({ kind: 'flipped', stopCancelled: true });
    expect(x.count('reduceOnlyClose')).toBe(0);
  });
  it('hedge mode re-checked at fire time → no order', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.hedge = true;
    expect((await executeClose(x, rule, BAR)).kind).toBe('hedge-mode');
    expect(x.count('reduceOnlyClose')).toBe(0);
  });
  it('the stop is cancelled only after the position reads zero', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.closeQ.push(() => x.fill(CID, 0.002)); // exchange says FILLED but the position still reads open
    x.positionQ.push(0.002, 0.002, 0.002);
    const o = await executeClose(x, rule, BAR);
    expect(o.kind).not.toBe('closed');
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
});

describe('post-order re-read fails', () => {
  it('FILLED in full but positionRisk unreachable → closed, stop NOT cancelled (deferred), no remainder order', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    x.positionQ.push(0.002, new Error('down'), new Error('down'));
    const o = await executeClose(x, rule, BAR);
    expect(o).toMatchObject({ kind: 'closed', stopCancelled: false });
    expect(x.count('reduceOnlyClose')).toBe(1);
    expect(x.count('cancelDisasterStop')).toBe(0);
  });
  it('filters unavailable → uses the ones stored at arm time, never guessed step sizes', async () => {
    const x = new FakeExchange();
    x.filters = { tickSize: 0.1, stepSize: 0.0001, minQty: 0.0001, pricePrecision: 2, quantityPrecision: 4 };
    const rule = await armed(x);
    (x as any).symbolFilters = async () => {
      throw new Error('down');
    };
    x.amt = 0.0025;
    await executeClose(x, rule, BAR);
    expect(x.calls.find((c) => c.m === 'reduceOnlyClose')!.args[2]).toBe('0.0025');
  });
});

describe('disarm', () => {
  it('cancels on the endpoint that placed the stop', async () => {
    const x = new FakeExchange();
    const rule = await armed(x);
    expect(await disarmRule(x, rule)).toEqual({ ok: true, alreadyGone: false });
    expect((x.calls[0]!.args[1] as any).endpoint).toBe('algoOrder');
  });
});

describe('arm with an unknown stop outcome (arch review)', () => {
  const unknownErr = async () => new (await import('../src/binance.js')).DisasterStopError('net', [], null, true);
  it('cleanup not confirmed → stop-unknown with the deterministic id, never "stop refused / no stop"', async () => {
    for (const cleanup of [async () => false, async () => { throw new Error('net'); }, undefined]) {
      const x = new FakeExchange();
      (x as any).cancelStopEverywhere = cleanup;
      x.stopQ.push(await unknownErr());
      const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r9' });
      expect(r).toMatchObject({ ok: false, reason: 'stop-unknown', message: 'NOT armed | stop may be on Binance', stopClientId: 'cc-r9-ds' });
    }
  });
  it('cleanup confirmed → still the plain refusal', async () => {
    const x = new FakeExchange();
    (x as any).cancelStopEverywhere = async () => true;
    x.stopQ.push(await unknownErr());
    const r = await armRule(x, { symbol: 'BTCUSDT', line: 59_800, interval: '1h', disasterPct: 1.5, ruleId: 'r9' });
    expect(r).toMatchObject({ ok: false, reason: 'stop-refused' });
  });
});
