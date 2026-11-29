import { describe, expect, it } from 'vitest';
import {
  barOpenAt, boundaryOf, cancelVeto, clientOrderId, decide, disasterStopPrice, finalWindowMs, GRACE_MS, isBreach,
  LATE_MS, phaseAt, positionCheck, relation, veto, VETO_CANCEL_MS, type Rule,
} from '../src/engine.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 29, 10, 0, 0); // a 1h bar open
const rule = (over: Partial<Rule> = {}): Rule => ({
  id: 'abc123', symbol: 'BTCUSDT', side: 'LONG', line: 59_800, interval: '1h', armedAt: T0 + 5 * 60_000, vetoes: {}, decided: {}, ...over,
});

describe('breach test', () => {
  it('long breaches only strictly below the line', () => {
    expect(isBreach('LONG', 59_799.9, 59_800)).toBe(true);
    expect(isBreach('LONG', 59_800.1, 59_800)).toBe(false);
  });
  it('short breaches only strictly above the line', () => {
    expect(isBreach('SHORT', 59_800.1, 59_800)).toBe(true);
    expect(isBreach('SHORT', 59_799.9, 59_800)).toBe(false);
  });
  it('equality is never a breach, either side', () => {
    expect(isBreach('LONG', 59_800, 59_800)).toBe(false);
    expect(isBreach('SHORT', 59_800, 59_800)).toBe(false);
    expect(relation(59_800, 59_800)).toBe('AT');
  });
});

describe('window math', () => {
  it('bars align to UTC interval multiples; boundary = k.T + 1', () => {
    expect(barOpenAt(T0 + 1234, '1h')).toBe(T0);
    expect(boundaryOf(T0, '1h')).toBe(T0 + H);
    expect(boundaryOf(T0, '1m')).toBe(T0 + 60_000);
  });
  it('final window is 60 s for 1H/4H/1D and 20 s for 1m demo', () => {
    expect(finalWindowMs('1h')).toBe(60_000);
    expect(finalWindowMs('4h')).toBe(60_000);
    expect(finalWindowMs('1d')).toBe(60_000);
    expect(finalWindowMs('1m')).toBe(20_000);
  });
  it('armed → countdown at boundary − 60 s → grace (0:00) → reading', () => {
    const r = rule();
    expect(phaseAt(r, T0 + H - 60_001).kind).toBe('armed');
    const c = phaseAt(r, T0 + H - 47_000);
    expect(c).toMatchObject({ kind: 'countdown', secsLeft: 47, barOpenTime: T0 });
    expect(phaseAt(r, T0 + H - 1).kind).toBe('countdown');
    expect(phaseAt(r, T0 + H)).toMatchObject({ kind: 'grace', barOpenTime: T0, msLeft: 0 });
    expect(phaseAt(r, T0 + H + GRACE_MS - 1).kind).toBe('grace');
    expect(phaseAt(r, T0 + H + GRACE_MS)).toMatchObject({ kind: 'reading', barOpenTime: T0 });
  });
  it('once a bar is decided the next bar is the active one', () => {
    const r = rule({ decided: { [T0]: 'hold' } });
    expect(phaseAt(r, T0 + H + 2_000)).toMatchObject({ kind: 'armed', barOpenTime: T0 + H });
  });
  it('a bar that closed before arming is never shown as pending', () => {
    const r = rule({ armedAt: T0 + H + 500 });
    expect(phaseAt(r, T0 + H + 600)).toMatchObject({ kind: 'armed', barOpenTime: T0 + H });
  });
  it('1m demo: countdown in the last 20 s', () => {
    const r = rule({ interval: '1m', armedAt: T0 });
    expect(phaseAt(r, T0 + 39_999).kind).toBe('armed');
    expect(phaseAt(r, T0 + 40_000)).toMatchObject({ kind: 'countdown', secsLeft: 20 });
  });
});

describe('veto', () => {
  it('accepted inside the final window', () => {
    const r = rule();
    expect(veto(r, T0, T0 + H - 30_000, 'glasses').ok).toBe(true);
  });
  it('accepted at 0:00 during the 1,000 ms grace after the boundary', () => {
    const r = rule();
    expect(veto(r, T0, T0 + H + GRACE_MS - 1, 'glasses').ok).toBe(true);
  });
  it('rejected at boundary + grace (too late)', () => {
    const r = rule();
    expect(veto(r, T0, T0 + H + GRACE_MS, 'glasses')).toMatchObject({ ok: false, reason: 'too-late' });
  });
  it('rejected before the final window opens', () => {
    const r = rule();
    expect(veto(r, T0, T0 + H - 60_001, 'glasses')).toMatchObject({ ok: false, reason: 'not-in-window' });
  });
  it('phone fallback and glasses share one path: same grace, same idempotency', () => {
    const a = rule();
    const b = rule();
    const t = T0 + H + 999;
    expect(veto(a, T0, t, 'glasses').ok).toBe(veto(b, T0, t, 'phone').ok);
    expect(veto(a, T0, t, 'phone')).toMatchObject({ ok: false, reason: 'already-vetoed' });
    expect(veto(b, T0, t, 'glasses')).toMatchObject({ ok: false, reason: 'already-vetoed' });
    expect(veto(rule(), T0, T0 + H + GRACE_MS, 'phone').ok).toBe(veto(rule(), T0, T0 + H + GRACE_MS, 'glasses').ok);
  });
  it('applies to that bar only; the next bar still fires', () => {
    const r = rule();
    veto(r, T0, T0 + H - 10_000, 'glasses');
    expect(decide(r, { openTime: T0, close: 59_000, source: 'ws' }, T0 + H + GRACE_MS)).toMatchObject({ action: 'vetoed', breach: true });
    expect(decide(r, { openTime: T0 + H, close: 59_000, source: 'ws' }, T0 + 2 * H + GRACE_MS)).toMatchObject({ action: 'fire' });
  });
  it('cancel within 500 ms (menu-gesture guard) restores the close', () => {
    const r = rule();
    const t = T0 + H - 5_000;
    veto(r, T0, t, 'glasses');
    expect(cancelVeto(r, T0, t + VETO_CANCEL_MS).ok).toBe(true);
    expect(decide(r, { openTime: T0, close: 59_000, source: 'ws' }, T0 + H + GRACE_MS).action).toBe('fire');
  });
  it('cancel after 500 ms is stale; cancel after the grace loses', () => {
    const r = rule();
    veto(r, T0, T0 + H - 5_000, 'glasses');
    expect(cancelVeto(r, T0, T0 + H - 5_000 + VETO_CANCEL_MS + 1)).toMatchObject({ ok: false, reason: 'stale' });
    const r2 = rule();
    veto(r2, T0, T0 + H + 900, 'glasses');
    expect(cancelVeto(r2, T0, T0 + H + GRACE_MS)).toMatchObject({ ok: false, reason: 'too-late' });
  });
});

describe('decide', () => {
  it('never decides before boundary + grace', () => {
    const r = rule();
    expect(decide(r, { openTime: T0, close: 59_000, source: 'ws' }, T0 + H + 437)).toEqual({ action: 'wait', until: T0 + H + GRACE_MS });
    expect(r.decided).toEqual({});
  });
  it('fires on breach with a deterministic client id', () => {
    const r = rule();
    expect(decide(r, { openTime: T0, close: 59_640, source: 'ws' }, T0 + H + GRACE_MS)).toEqual({
      action: 'fire', clientOrderId: `cc-abc123-${T0}`, close: 59_640, barOpenTime: T0,
    });
  });
  it('holds when the close is on the right side', () => {
    expect(decide(rule(), { openTime: T0, close: 59_912, source: 'ws' }, T0 + H + GRACE_MS).action).toBe('hold');
  });
  it('idempotent: k.x then the REST row for the same bar fires once', () => {
    const r = rule();
    expect(decide(r, { openTime: T0, close: 59_000, source: 'ws' }, T0 + H + GRACE_MS).action).toBe('fire');
    expect(decide(r, { openTime: T0, close: 59_000, source: 'rest' }, T0 + H + 3_000)).toEqual({ action: 'duplicate', previous: 'fire' });
  });
  it('fallback path: a REST-decided bar is decided exactly like a WS one', () => {
    const a = rule();
    const b = rule();
    const ws = decide(a, { openTime: T0, close: 59_000, source: 'ws' }, T0 + H + 3_000);
    const rest = decide(b, { openTime: T0, close: 59_000, source: 'rest' }, T0 + H + 3_000);
    expect(rest).toEqual(ws);
  });
  it('a bar that closed before arming is ignored', () => {
    const r = rule({ armedAt: T0 + H });
    expect(decide(r, { openTime: T0, close: 1, source: 'ws' }, T0 + H + 5_000).action).toBe('before-arm');
  });
  it('short side', () => {
    const r = rule({ side: 'SHORT', line: 60_000 });
    expect(decide(r, { openTime: T0, close: 60_000.5, source: 'ws' }, T0 + H + GRACE_MS).action).toBe('fire');
  });
});

describe('ids, positions, stop price', () => {
  it('client ids fit Binance (≤ 36 chars, allowed charset) including the -r retry id', () => {
    const id = clientOrderId('a1b2c3d4e5', T0, true);
    expect(id.length).toBeLessThanOrEqual(36);
    expect(id).toMatch(/^[.A-Z:/a-z0-9_-]{1,36}$/);
  });
  it('position checks: gone / flipped / ok', () => {
    expect(positionCheck('LONG', 0)).toBe('gone');
    expect(positionCheck('LONG', -0.002)).toBe('flipped');
    expect(positionCheck('SHORT', 0.002)).toBe('flipped');
    expect(positionCheck('LONG', 0.002)).toBe('ok');
  });
  it('disaster stop sits beyond the line, away from the position', () => {
    expect(disasterStopPrice('LONG', 59_800, 1.5)).toBeCloseTo(58_903, 0);
    expect(disasterStopPrice('SHORT', 59_800, 1.5)).toBeCloseTo(60_697, 0);
  });
});

describe('decide guards the bar id like veto', () => {
  it('NaN, off-grid or non-finite input is invalid — never a fire with a NaN client id', () => {
    const now = T0 + H + GRACE_MS + 10;
    for (const bar of [
      { openTime: Number.NaN, close: 59_000, source: 'ws' as const },
      { openTime: T0 + 1, close: 59_000, source: 'ws' as const },
      { openTime: T0, close: Number.NaN, source: 'ws' as const },
    ]) {
      const r = rule();
      expect(decide(r, bar, now)).toEqual({ action: 'invalid' });
      expect(r.decided).toEqual({});
    }
    expect(decide(rule(), { openTime: T0, close: 59_000, source: 'ws' }, now)).toMatchObject({ action: 'fire' });
  });
});

describe('a bar decided too late is reported, never acted on', () => {
  it('past boundary + LATE_MS → late (decided missed); just inside → fire', () => {
    const r = rule();
    expect(decide(r, { openTime: T0, close: 59_000, source: 'rest' }, T0 + H + LATE_MS + 1)).toEqual({ action: 'late', barOpenTime: T0, close: 59_000 });
    expect(r.decided[String(T0)]).toBe('missed');
    expect(decide(rule(), { openTime: T0, close: 59_000, source: 'rest' }, T0 + H + LATE_MS)).toMatchObject({ action: 'fire' });
    expect(LATE_MS).toBeGreaterThan(37_000); // the whole REST reading window still decides in time
  });
});
