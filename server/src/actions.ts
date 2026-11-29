/**
 * Arm and close — the two places Close Call touches the exchange. Written against a narrow port so the whole failure
 * path is unit-tested with a scripted fake (test/actions.test.ts) and runs unchanged against BinanceClient on testnet.
 */
import { BinanceError, DisasterStopError, errInfo, toStep, type DisasterStop, type OrderResult, type Position, type SymbolFilters } from './binance.js';
import { closeSide, disasterStopPrice, positionCheck, validateArm, clientOrderId, type Interval, type Rule, type RuleSide } from './engine.js';

export interface ExchangePort {
  serverNow(): number;
  position(symbol: string): Promise<Position>;
  isHedgeMode(): Promise<boolean>;
  symbolFilters(symbol: string): Promise<SymbolFilters>;
  reduceOnlyClose(symbol: string, side: 'BUY' | 'SELL', quantity: string, clientId: string): Promise<OrderResult>;
  queryOrder(symbol: string, clientId: string): Promise<OrderResult | null>;
  placeDisasterStop(symbol: string, side: 'BUY' | 'SELL', stopPrice: string, clientId: string): Promise<DisasterStop>;
  cancelDisasterStop(symbol: string, stop: Pick<DisasterStop, 'endpoint' | 'clientId'>): Promise<{ cancelled: boolean; alreadyGone: boolean }>;
  /** Optional: used to clean up after a stop POST with an unknown outcome, and to verify the stop is still live. */
  cancelStopEverywhere?(symbol: string, clientId: string): Promise<boolean>;
  stopIsLive?(symbol: string, stop: Pick<DisasterStop, 'endpoint' | 'clientId'>): Promise<boolean>;
}

export interface ArmedRule extends Rule {
  qtyAtArm: number;
  disasterPct: number;
  stop: DisasterStop;
  /** Symbol filters read at arm time, so a cold restart never rounds with guessed step sizes. */
  filters?: SymbolFilters;
}

export interface ArmRequest {
  symbol: string;
  line: number;
  interval: Interval;
  disasterPct: number;
  /** Optional: if given it must match the live position's side. */
  side?: RuleSide;
  ruleId: string;
}

export type ArmResult =
  | { ok: true; rule: ArmedRule; position: Position }
  | { ok: false; reason: 'hedge-mode' | 'no-position' | 'side-mismatch' | 'invalid' | 'stop-refused' | 'stop-unknown' | 'exchange-error'; message: string; code?: number | null; attempts?: DisasterStop['attempts']; stopClientId?: string; stopPrice?: number };

/**
 * Atomic arm: one-way mode → live position → disaster stop on the exchange (classic, then algo) → rule.
 * If the stop is refused on both endpoints the rule is NOT armed. Never an armed rule without the exchange backstop.
 */
export async function armRule(x: ExchangePort, req: ArmRequest): Promise<ArmResult> {
  try {
    if (await x.isHedgeMode()) return { ok: false, reason: 'hedge-mode', message: 'Hedge mode | switch to one-way' };
    const pos = await x.position(req.symbol);
    if (pos.positionAmt === 0) return { ok: false, reason: 'no-position', message: 'No position | nothing to arm' };
    const side: RuleSide = pos.positionAmt > 0 ? 'LONG' : 'SHORT';
    if (req.side && req.side !== side) return { ok: false, reason: 'side-mismatch', message: `Position is ${side}, not ${req.side}` };
    const invalid = validateArm(side, req.line, req.disasterPct);
    if (invalid) return { ok: false, reason: 'invalid', message: invalid };
    const f = await x.symbolFilters(req.symbol);
    const stopPrice = toStep(disasterStopPrice(side, req.line, req.disasterPct), f.tickSize);
    let stop: DisasterStop;
    try {
      stop = await x.placeDisasterStop(req.symbol, closeSide(side), stopPrice, `cc-${req.ruleId}-ds`);
    } catch (e) {
      const code = e instanceof DisasterStopError ? e.code : errInfo(e).code;
      const attempts = e instanceof DisasterStopError ? e.attempts : undefined;
      const stopClientId = `cc-${req.ruleId}-ds`;
      // The POST may have reached the exchange (timeout / network): remove any stop with this id before saying NOT armed.
      if (!(e instanceof DisasterStopError) || e.outcomeUnknown) {
        const cleaned = x.cancelStopEverywhere ? await x.cancelStopEverywhere(req.symbol, stopClientId).catch(() => false) : false;
        // Cleanup not confirmed: never claim "no stop". The caller hands the id to the orphan janitor.
        if (!cleaned) return { ok: false, reason: 'stop-unknown', message: 'NOT armed | stop may be on Binance', code, attempts, stopClientId, stopPrice: Number(stopPrice) };
      }
      return { ok: false, reason: 'stop-refused', message: `NOT armed | stop refused`, code, attempts };
    }
    const now = x.serverNow();
    const rule: ArmedRule = {
      id: req.ruleId,
      symbol: req.symbol,
      side,
      line: req.line,
      interval: req.interval,
      armedAt: now,
      vetoes: {},
      decided: {},
      qtyAtArm: Math.abs(pos.positionAmt),
      disasterPct: req.disasterPct,
      stop,
      filters: f,
    };
    return { ok: true, rule, position: pos };
  } catch (e) {
    const i = errInfo(e);
    return { ok: false, reason: 'exchange-error', message: i.msg, code: i.code };
  }
}

export type CloseOutcome =
  | { kind: 'closed'; qty: number; avgPrice: number; orderId: number; clientOrderId: string; exchangeTime: number; stopCancelled: boolean }
  | { kind: 'closed-by-disaster-stop'; stopCancelled: boolean }
  | { kind: 'closed-elsewhere'; stopCancelled: boolean }
  | { kind: 'flipped'; stopCancelled: boolean }
  | { kind: 'hedge-mode'; stopCancelled: boolean }
  | { kind: 'dust'; remaining: number; filledQty: number; avgPrice: number }
  | { kind: 'not-closed'; code: number | null; message: string };

export interface CloseLog {
  (event: string, data?: Record<string, unknown>): void;
}

const LIVE = new Set(['NEW', 'PARTIALLY_FILLED', 'FILLED']);
export const MAX_RETRIES = 2;

/**
 * The close. Safety-first failure path (spec §6):
 *  - re-read positionRisk FIRST after any error (the disaster stop can fire in the same second): zero → done;
 *  - query by origClientOrderId before any retry (never a blind resend); ≤ 2 retries with the SAME client id;
 *  - partial fill → re-read; remainder ≥ minQty → close it with `<id>-r`; below → dust (the closePosition stop covers it);
 *  - the disaster stop is cancelled ONLY after the position reads zero.
 */
export async function executeClose(x: ExchangePort, rule: ArmedRule, barOpenTime: number, log: CloseLog = () => {}): Promise<CloseOutcome> {
  const cancelStop = async (): Promise<boolean> => {
    try {
      const r = await x.cancelDisasterStop(rule.symbol, rule.stop);
      log('stop-cancelled', { ...r, endpoint: rule.stop.endpoint });
      return true;
    } catch (e) {
      log('stop-cancel-failed', errInfo(e));
      return false;
    }
  };
  const readPos = async (): Promise<Position | null> => {
    for (let i = 0; i < 2; i++) {
      try {
        return await x.position(rule.symbol);
      } catch (e) {
        log('position-read-failed', errInfo(e));
      }
    }
    return null;
  };

  // Hedge first: in hedge mode positionRisk has no one-way row, and the position read refuses rather than guess.
  try {
    if (await x.isHedgeMode()) return { kind: 'hedge-mode', stopCancelled: false };
  } catch (e) {
    log('hedge-check-failed', errInfo(e)); // one-way was verified at arm; carry on
  }
  let pos = await readPos();
  if (!pos) return { kind: 'not-closed', code: null, message: 'positionRisk unreachable' };
  const chk = positionCheck(rule.side, pos.positionAmt);
  // One flat read at fire time does not strip the stop: the caller hands it to the orphan janitor, which cancels it once
  // the next position read confirms flat (same two-read rule as the poll's auto-disarm).
  if (chk === 'gone') return { kind: 'closed-elsewhere', stopCancelled: false };
  if (chk === 'flipped') return { kind: 'flipped', stopCancelled: await cancelStop() };

  // Filters: live read, else the ones stored at arm time; never guessed step sizes (a wrong step floors the size).
  const f = await x.symbolFilters(rule.symbol).catch(() => rule.filters ?? null);
  const qtyStr = (q: number) => (f ? toStep(q, f.stepSize) : String(q));
  const minQty = f?.minQty ?? 0;
  const side = closeSide(rule.side);
  const id = clientOrderId(rule.id, barOpenTime);

  const queryConfirmed = async (cid: string): Promise<OrderResult | null | 'unknown'> => {
    for (let i = 0; i < 3; i++) {
      try {
        return await x.queryOrder(rule.symbol, cid);
      } catch (qe) {
        log('order-query-failed', { attempt: i, ...errInfo(qe) });
        await sleep(200);
      }
    }
    return 'unknown';
  };

  /** Sends once, then on any failure: position first, query second, resend (same id) only if the exchange has no such order. */
  const sendWithRecovery = async (qty: string, cid: string): Promise<OrderResult | 'flat' | { error: unknown }> => {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        log('order-send', { clientOrderId: cid, qty, attempt });
        return await x.reduceOnlyClose(rule.symbol, side, qty, cid);
      } catch (e) {
        lastErr = e;
        log('order-error', { clientOrderId: cid, attempt, ...errInfo(e) });
        const p = await readPos();
        if (p && p.positionAmt === 0) {
          const q = await x.queryOrder(rule.symbol, cid).catch(() => null);
          if (q && q.executedQty > 0) return q;
          return 'flat';
        }
        // Unknown whether the order exists → never resend blind. Ask up to 3 times; still unknown → give up (stop stays).
        const q = await queryConfirmed(cid);
        if (q === 'unknown') return { error: e };
        if (q && LIVE.has(q.status)) return q;
        // No such order on the exchange → safe to resend with the same id.
      }
    }
    return { error: lastErr };
  };

  const absQty = Math.abs(pos.positionAmt);
  const first = await sendWithRecovery(qtyStr(absQty), id);
  if (first === 'flat') return { kind: 'closed-by-disaster-stop', stopCancelled: await cancelStop() };
  if ('error' in first) {
    const i = errInfo(first.error);
    return { kind: 'not-closed', code: i.code, message: i.msg };
  }

  // Order exists. Confirm against the position, not the order status.
  const reread = await readPos();
  if (!reread) {
    // Position unknown: never reuse the pre-order read (it would send a full-size remainder into a flat position).
    if (first.status === 'FILLED' && first.executedQty >= absQty) {
      return { kind: 'closed', qty: first.executedQty, avgPrice: first.avgPrice, orderId: first.orderId, clientOrderId: first.clientOrderId || id, exchangeTime: first.updateTime, stopCancelled: false };
    }
    return { kind: 'not-closed', code: null, message: `order ${first.status} ${first.executedQty}; positionRisk unreachable` };
  }
  pos = reread;
  if (pos.positionAmt === 0) {
    return { kind: 'closed', qty: first.executedQty || absQty, avgPrice: first.avgPrice, orderId: first.orderId, clientOrderId: first.clientOrderId || id, exchangeTime: first.updateTime, stopCancelled: await cancelStop() };
  }
  if (positionCheck(rule.side, pos.positionAmt) === 'flipped') {
    // reduce-only cannot flip; something else traded. Keep the stop, report.
    return { kind: 'not-closed', code: null, message: 'position changed during close' };
  }
  const remaining = Math.abs(pos.positionAmt);
  log('partial-fill', { filled: first.executedQty, remaining });
  if (remaining < minQty) return { kind: 'dust', remaining, filledQty: first.executedQty, avgPrice: first.avgPrice };

  const rid = clientOrderId(rule.id, barOpenTime, true);
  const second = await sendWithRecovery(qtyStr(remaining), rid);
  if (second === 'flat') return { kind: 'closed', qty: first.executedQty, avgPrice: first.avgPrice, orderId: first.orderId, clientOrderId: first.clientOrderId || id, exchangeTime: first.updateTime, stopCancelled: await cancelStop() };
  if ('error' in second) {
    const i = errInfo(second.error);
    return { kind: 'not-closed', code: i.code, message: `partial fill ${first.executedQty}; remainder failed: ${i.msg}` };
  }
  const reread2 = await readPos();
  const totalQty = first.executedQty + second.executedQty;
  const avg = totalQty > 0 ? (first.avgPrice * first.executedQty + second.avgPrice * second.executedQty) / totalQty : 0;
  if (!reread2) return { kind: 'not-closed', code: null, message: `remainder ${second.status} ${second.executedQty}; positionRisk unreachable` };
  if (reread2.positionAmt === 0) {
    return { kind: 'closed', qty: totalQty, avgPrice: avg, orderId: second.orderId, clientOrderId: rid, exchangeTime: second.updateTime, stopCancelled: await cancelStop() };
  }
  const left = Math.abs(reread2.positionAmt);
  if (left < minQty) return { kind: 'dust', remaining: left, filledQty: totalQty, avgPrice: avg };
  return { kind: 'not-closed', code: null, message: `still open: ${left}` };
}

/** Disarm: cancel the disaster stop on its own endpoint. Explicit, because it removes protection. */
export async function disarmRule(x: ExchangePort, rule: ArmedRule): Promise<{ ok: boolean; alreadyGone?: boolean; code?: number | null; message?: string }> {
  try {
    const r = await x.cancelDisasterStop(rule.symbol, rule.stop);
    return { ok: true, alreadyGone: r.alreadyGone };
  } catch (e) {
    const i = errInfo(e);
    return { ok: false, code: i.code, message: i.msg };
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export { BinanceError };
