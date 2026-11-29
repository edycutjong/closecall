/**
 * Close Call rule engine — pure, no I/O, deterministic. Every function takes `now` (exchange clock, ms) explicitly.
 *
 * The rule: a stop that fires only on the candle CLOSE. Long → breach iff close < line; short → breach iff close > line;
 * equal is no breach. During the final window of every armed bar the glasses show a countdown; one click skips this
 * close (veto). The veto window ends at the bar boundary + a 1,000 ms transport grace, and the engine never sends the
 * close before that instant, so a tap made at 0:00 on the glasses still lands.
 */

export type RuleSide = 'LONG' | 'SHORT';
export type Interval = '1m' | '1h' | '4h' | '1d';

export const GRACE_MS = 1000;
/** If no k.x=true arrives within this long after the boundary, read the close over REST (last aggTrade before it). */
export const KX_FALLBACK_MS = 3000;
/** Gaps between fallback reads: first at boundary + 3 s, then +2, +3, +5, +8, +13 s (last read ≈ boundary + 34 s). */
export const FALLBACK_READ_GAPS_MS = [0, 2000, 3000, 5000, 8000, 13000];
/** How long after the boundary a bar may still be "reading": the whole fallback schedule plus a 3 s request margin. */
export const READING_WINDOW_MS = KX_FALLBACK_MS + FALLBACK_READ_GAPS_MS.reduce((a, b) => a + b, 0) + 3000;
/** A veto cancel (menu-gesture guard) is honoured only within this long of its veto. */
export const VETO_CANCEL_MS = 500;
/** A bar decided later than boundary + this (asleep, offline, a fallback that overran) is reported, never acted on:
 *  nobody could veto it, and the close it saw may be long gone. Covers the whole REST reading window plus 30 s. */
export const LATE_MS = READING_WINDOW_MS + 30_000;

const MIN = 60_000;
export const INTERVAL_MS: Record<Interval, number> = { '1m': MIN, '1h': 60 * MIN, '4h': 240 * MIN, '1d': 1440 * MIN };

/** Final window: 60 s for 1H/4H/1D, 20 s for the labelled 1m demo mode. */
export function finalWindowMs(interval: Interval): number {
  return interval === '1m' ? 20_000 : 60_000;
}

export function intervalLabel(interval: Interval): string {
  return interval === '1m' ? '1m DEMO' : interval.toUpperCase();
}

export function isInterval(v: unknown): v is Interval {
  return v === '1m' || v === '1h' || v === '4h' || v === '1d';
}

/** Bars are aligned to UTC epoch multiples of the interval (Binance kline open times). */
export function barOpenAt(now: number, interval: Interval): number {
  const ms = INTERVAL_MS[interval];
  return Math.floor(now / ms) * ms;
}

/** Boundary = k.T + 1 = next bar's open time. */
export function boundaryOf(barOpenTime: number, interval: Interval): number {
  return barOpenTime + INTERVAL_MS[interval];
}

export function isBreach(side: RuleSide, close: number, line: number): boolean {
  return side === 'LONG' ? close < line : close > line;
}

/** BELOW / ABOVE / AT, for the countdown line. */
export function relation(price: number, line: number): 'BELOW' | 'ABOVE' | 'AT' {
  return price < line ? 'BELOW' : price > line ? 'ABOVE' : 'AT';
}

/** Max 36 chars, Binance pattern ^[.A-Z:/a-z0-9_-]{1,36}$. ruleId ≤ 16 chars keeps the "-r" retry id inside 36. */
export function clientOrderId(ruleId: string, barOpenTime: number, retry = false): string {
  return `cc-${ruleId}-${barOpenTime}${retry ? '-r' : ''}`;
}

export interface Veto {
  barOpenTime: number;
  at: number;
  source: 'glasses' | 'phone';
}

export interface Rule {
  id: string;
  symbol: string;
  side: RuleSide;
  line: number;
  interval: Interval;
  armedAt: number;
  /** barOpenTime → veto. A veto applies to that bar only; the rule stays armed. */
  vetoes: Record<string, Veto>;
  /** bars already decided (idempotency: one decision, at most one order, per rule + bar). */
  decided: Record<string, Decision['action'] | 'missed'>;
}

export type Phase =
  | { kind: 'armed'; barOpenTime: number; boundary: number; msToWindow: number }
  | { kind: 'countdown'; barOpenTime: number; boundary: number; msLeft: number; secsLeft: number; fraction: number }
  | { kind: 'grace'; barOpenTime: number; boundary: number; msLeft: 0 }
  | { kind: 'reading'; barOpenTime: number; boundary: number };

/**
 * Where `now` sits relative to the bar that is about to close. Between boundary and boundary + grace the bar that just
 * closed is still the one being decided (COUNTDOWN stays at 0:00, the veto still lands); after the grace and before the
 * decision → reading. `lastDecidedBar` lets the caller say the previous bar is done so we move on to the next one.
 */
export function phaseAt(rule: Pick<Rule, 'interval' | 'decided' | 'armedAt'>, now: number): Phase {
  const ms = INTERVAL_MS[rule.interval];
  const currentOpen = barOpenAt(now, rule.interval);
  const prevOpen = currentOpen - ms;
  const prevBoundary = currentOpen;
  // The previous bar is still pending until it is decided.
  // ...but only if it closed after the rule was armed (a bar that closed before arming is not ours).
  if (prevBoundary > rule.armedAt && !(String(prevOpen) in rule.decided) && now - prevBoundary < ms) {
    if (now < prevBoundary + GRACE_MS) return { kind: 'grace', barOpenTime: prevOpen, boundary: prevBoundary, msLeft: 0 };
    if (now < prevBoundary + READING_WINDOW_MS) return { kind: 'reading', barOpenTime: prevOpen, boundary: prevBoundary };
  }
  const boundary = currentOpen + ms;
  const win = finalWindowMs(rule.interval);
  const msLeft = boundary - now;
  if (msLeft <= win) {
    return { kind: 'countdown', barOpenTime: currentOpen, boundary, msLeft, secsLeft: Math.ceil(msLeft / 1000), fraction: msLeft / win };
  }
  return { kind: 'armed', barOpenTime: currentOpen, boundary, msToWindow: msLeft - win };
}

export type VetoResult =
  | { ok: true; veto: Veto }
  | { ok: false; reason: 'too-late' | 'not-in-window' | 'already-decided' | 'already-vetoed' | 'bad-bar'; veto?: Veto };

/**
 * One code path for the glasses click and the phone fallback button: same window, same grace, same idempotency.
 * Accepted iff the bar is in its final window or its grace, i.e. windowOpen ≤ now < boundary + GRACE_MS.
 */
export function veto(rule: Rule, barOpenTime: number, now: number, source: Veto['source']): VetoResult {
  // A veto that is acknowledged but keyed to no real bar would let the close fire: reject anything that is not an
  // interval-aligned bar open time (NaN, strings, off-by-one).
  if (!Number.isSafeInteger(barOpenTime) || barOpenTime % INTERVAL_MS[rule.interval] !== 0) return { ok: false, reason: 'bad-bar' };
  const key = String(barOpenTime);
  const existing = rule.vetoes[key];
  if (existing) return { ok: false, reason: 'already-vetoed', veto: existing };
  if (key in rule.decided) return { ok: false, reason: 'already-decided' };
  const boundary = boundaryOf(barOpenTime, rule.interval);
  if (now >= boundary + GRACE_MS) return { ok: false, reason: 'too-late' };
  if (now < boundary - finalWindowMs(rule.interval)) return { ok: false, reason: 'not-in-window' };
  const v: Veto = { barOpenTime, at: now, source };
  rule.vetoes[key] = v;
  return { ok: true, veto: v };
}

/**
 * Menu-gesture guard: the OS menu gesture starts with a tap. If that tap reached us as a veto, a long press / menu-open
 * within VETO_CANCEL_MS cancels it — but only before boundary + grace (vetoes are evaluated there, so the guard never
 * extends the grace).
 */
export function cancelVeto(rule: Rule, barOpenTime: number, now: number): { ok: boolean; reason?: 'no-veto' | 'too-late' | 'stale' } {
  if (!Number.isSafeInteger(barOpenTime)) return { ok: false, reason: 'no-veto' };
  const key = String(barOpenTime);
  const v = rule.vetoes[key];
  if (!v) return { ok: false, reason: 'no-veto' };
  if (key in rule.decided || now >= boundaryOf(barOpenTime, rule.interval) + GRACE_MS) return { ok: false, reason: 'too-late' };
  if (now - v.at > VETO_CANCEL_MS) return { ok: false, reason: 'stale' };
  delete rule.vetoes[key];
  return { ok: true };
}

export interface ClosedBar {
  openTime: number;
  close: number;
  /** 'ws' = kline stream k.x=true; 'rest' = fallback (last aggTrade before the boundary, two equal reads). */
  source: 'ws' | 'rest';
}

export type Decision =
  | { action: 'fire'; clientOrderId: string; close: number; barOpenTime: number }
  | { action: 'vetoed'; close: number; barOpenTime: number; breach: boolean }
  | { action: 'hold'; close: number; barOpenTime: number };

export type DecideResult =
  | Decision
  | { action: 'wait'; until: number }
  | { action: 'duplicate'; previous: Decision['action'] | 'missed' }
  | { action: 'before-arm' }
  | { action: 'invalid' }
  | { action: 'late'; barOpenTime: number; close: number };

/**
 * Decide one closed bar. Never before boundary + grace (returns `wait`). Idempotent: a bar decided once returns
 * `duplicate` forever after, so a k.x and a REST row for the same bar can never fire twice.
 * Mutates `rule.decided` (the caller persists it before sending any order).
 */
export function decide(rule: Rule, bar: ClosedBar, now: number): DecideResult {
  // Same id rule as veto(): every NaN comparison below is false, so a bad id would fall through to `fire`.
  if (!Number.isSafeInteger(bar.openTime) || bar.openTime % INTERVAL_MS[rule.interval] !== 0 || !Number.isFinite(bar.close)) return { action: 'invalid' };
  const key = String(bar.openTime);
  const prev = rule.decided[key];
  if (prev) return { action: 'duplicate', previous: prev };
  if (boundaryOf(bar.openTime, rule.interval) <= rule.armedAt) return { action: 'before-arm' };
  const notBefore = boundaryOf(bar.openTime, rule.interval) + GRACE_MS;
  if (now < notBefore) return { action: 'wait', until: notBefore };
  if (now > boundaryOf(bar.openTime, rule.interval) + LATE_MS) {
    rule.decided[key] = 'missed';
    return { action: 'late', barOpenTime: bar.openTime, close: bar.close };
  }
  const breach = isBreach(rule.side, bar.close, rule.line);
  let d: Decision;
  if (rule.vetoes[key]) d = { action: 'vetoed', close: bar.close, barOpenTime: bar.openTime, breach };
  else if (breach) d = { action: 'fire', clientOrderId: clientOrderId(rule.id, bar.openTime), close: bar.close, barOpenTime: bar.openTime };
  else d = { action: 'hold', close: bar.close, barOpenTime: bar.openTime };
  rule.decided[key] = d.action;
  return d;
}

/** Position checks used by the 15 s poll and at fire time. */
export function positionCheck(side: RuleSide, positionAmt: number): 'ok' | 'gone' | 'flipped' {
  if (positionAmt === 0) return 'gone';
  if ((side === 'LONG') !== positionAmt > 0) return 'flipped';
  return 'ok';
}

/** Closing side for a rule (reduce-only). */
export function closeSide(side: RuleSide): 'SELL' | 'BUY' {
  return side === 'LONG' ? 'SELL' : 'BUY';
}

/** Disaster stop price: `pct` beyond the line, away from the position (below for a long, above for a short). */
export function disasterStopPrice(side: RuleSide, line: number, pct: number): number {
  return side === 'LONG' ? line * (1 - pct / 100) : line * (1 + pct / 100);
}

/** Arm-time sanity: the line must be a positive number, the disaster stop must sit beyond the line. */
export function validateArm(side: RuleSide, line: number, pct: number): string | null {
  if (!Number.isFinite(line) || line <= 0) return 'line must be a positive price';
  if (!Number.isFinite(pct) || pct <= 0 || pct > 20) return 'disaster distance must be between 0 and 20 %';
  void side;
  return null;
}
