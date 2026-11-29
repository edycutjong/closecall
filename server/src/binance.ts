import { createHmac } from 'node:crypto';
import { TESTNET_REST, type Credentials } from './config.js';
import { writeOrderEvidence, type EvidenceSink } from './evidence.js';

/** Error carrying the exchange's own code (e.g. -2021, -4120) so callers and the glasses can show it. */
export class BinanceError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly httpStatus: number | null,
    readonly kind: 'exchange' | 'network' | 'timeout',
    /** The exchange's HTTP Date header on the refusal — the exchange-side timestamp for evidence. */
    readonly exchangeDate: string | null = null,
  ) {
    super(message);
    this.name = 'BinanceError';
  }
}

export type Side = 'BUY' | 'SELL';
export type PositionSideRule = 'LONG' | 'SHORT';

export interface Position {
  symbol: string;
  positionAmt: number; // signed: >0 long, <0 short
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  positionSide: string;
}

export interface SymbolFilters {
  tickSize: number;
  stepSize: number;
  minQty: number;
  pricePrecision: number;
  quantityPrecision: number;
}

export interface OrderResult {
  orderId: number;
  clientOrderId: string;
  status: string;
  executedQty: number;
  origQty: number;
  avgPrice: number;
  updateTime: number;
  raw: Record<string, unknown>;
}

/** Where the exchange accepted the disaster stop. Cancel MUST use the same endpoint. */
export interface DisasterStop {
  endpoint: 'order' | 'algoOrder';
  /** orderId (classic) or algoId (algo). */
  id: number;
  /** newClientOrderId (classic) or clientAlgoId (algo). */
  clientId: string;
  stopPrice: number;
  /** Every attempt, in order, for the evidence file (classic refusal code, then algo). */
  attempts: Array<{ endpoint: string; ok: boolean; code?: number | null; msg?: string; id?: number }>;
}

type Fetch = typeof fetch;

const EXCHANGE_DATE = Symbol('exchangeDate');
/** The exchange HTTP Date header of a response body returned by BinanceClient (null if absent). */
export function exchangeDateOf(body: unknown): string | null {
  return (body && typeof body === 'object' && (body as any)[EXCHANGE_DATE]) || null;
}

export interface BinanceClientOptions {
  baseUrl?: string;
  creds: Credentials;
  fetchImpl?: Fetch;
  evidence?: EvidenceSink;
  timeoutMs?: number;
  recvWindow?: number;
  now?: () => number;
}

/**
 * Refuses any host that is not the Binance USD-M Futures TESTNET. This is a safety property of the product
 * (a mainnet key pasted by mistake can never trade real money through Close Call), unit-tested in test/binance.test.ts.
 */
export function assertTestnet(baseUrl: string): void {
  let host: string;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:') throw new Error('not https');
    host = u.host;
  } catch {
    throw new Error(`Refusing base URL ${JSON.stringify(baseUrl)}: not a valid https URL`);
  }
  if (host !== new URL(TESTNET_REST).host) {
    throw new Error(`Refusing base URL ${baseUrl}: Close Call only trades on ${TESTNET_REST} (testnet)`);
  }
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function decimals(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** Floors to the step and prints without float noise. */
export function toStep(value: number, step: number): string {
  const d = decimals(step);
  const floored = Math.floor(value / step + 1e-9) * step;
  return floored.toFixed(d);
}

export class BinanceClient {
  readonly baseUrl: string;
  private readonly creds: Credentials;
  private readonly fetchImpl: Fetch;
  private readonly evidence: EvidenceSink;
  private readonly timeoutMs: number;
  private readonly recvWindow: number;
  private readonly now: () => number;
  /** serverTime - localTime, ms. */
  timeOffsetMs = 0;
  private filters = new Map<string, SymbolFilters>();

  constructor(opts: BinanceClientOptions) {
    this.baseUrl = opts.baseUrl ?? TESTNET_REST;
    assertTestnet(this.baseUrl);
    this.creds = opts.creds;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.evidence = opts.evidence ?? writeOrderEvidence;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.recvWindow = opts.recvWindow ?? 5000;
    this.now = opts.now ?? Date.now;
  }

  /** Exchange-clock now (offset-corrected against /fapi/v1/time). */
  serverNow(): number {
    return this.now() + this.timeOffsetMs;
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
    signed = true,
  ): Promise<any> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.append(k, String(v));
    if (signed) {
      qs.append('recvWindow', String(this.recvWindow));
      qs.append('timestamp', String(Math.round(this.serverNow())));
      const sig = createHmac('sha256', this.creds.apiSecret).update(qs.toString()).digest('hex');
      qs.append('signature', sig);
    }
    const url = `${this.baseUrl}${path}${qs.size ? `?${qs.toString()}` : ''}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: signed ? { 'X-MBX-APIKEY': this.creds.apiKey } : {},
        signal: ctrl.signal,
      });
    } catch (e) {
      const aborted = (e as Error).name === 'AbortError';
      throw new BinanceError(aborted ? `timeout after ${this.timeoutMs} ms` : `network: ${(e as Error).message}`, null, null, aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new BinanceError(`non-JSON response (HTTP ${res.status}): ${text.slice(0, 120)}`, null, res.status, 'exchange', res.headers.get('date'));
    }
    if (!res.ok || (body && typeof body.code === 'number' && body.code < 0)) {
      throw new BinanceError(body?.msg ?? `HTTP ${res.status}`, typeof body?.code === 'number' ? body.code : null, res.status, 'exchange', res.headers.get('date'));
    }
    // The exchange's own HTTP Date header, kept (non-enumerable) for evidence records whose body has no timestamp.
    if (body && typeof body === 'object') Object.defineProperty(body, EXCHANGE_DATE, { value: res.headers.get('date'), enumerable: false });
    return body;
  }

  async syncTime(): Promise<number> {
    const t0 = this.now();
    const body = await this.request('GET', '/fapi/v1/time', {}, false);
    const t1 = this.now();
    this.timeOffsetMs = num(body.serverTime) - Math.round((t0 + t1) / 2);
    return this.timeOffsetMs;
  }

  async symbolFilters(symbol: string): Promise<SymbolFilters> {
    const cached = this.filters.get(symbol);
    if (cached) return cached;
    const info = await this.request('GET', '/fapi/v1/exchangeInfo', {}, false);
    const s = (info.symbols as any[]).find((x) => x.symbol === symbol);
    if (!s) throw new Error(`symbol ${symbol} not on testnet exchangeInfo`);
    const pf = s.filters.find((f: any) => f.filterType === 'PRICE_FILTER');
    const lf = s.filters.find((f: any) => f.filterType === 'MARKET_LOT_SIZE') ?? s.filters.find((f: any) => f.filterType === 'LOT_SIZE');
    const f: SymbolFilters = {
      tickSize: num(pf?.tickSize),
      stepSize: num(lf?.stepSize),
      minQty: num(lf?.minQty),
      pricePrecision: num(s.pricePrecision),
      quantityPrecision: num(s.quantityPrecision),
    };
    this.filters.set(symbol, f);
    return f;
  }

  /** true = hedge mode (refused: reduceOnly cannot be sent in Hedge Mode). */
  async isHedgeMode(): Promise<boolean> {
    const body = await this.request('GET', '/fapi/v1/positionSide/dual');
    return body.dualSidePosition === true || body.dualSidePosition === 'true';
  }

  async position(symbol: string): Promise<Position> {
    const rows = (await this.request('GET', '/fapi/v2/positionRisk', { symbol })) as any[];
    // Unknown is not flat: a missing row or a non-numeric amount must never read as 0 — a 0 here auto-disarms the rule
    // and cancels the disaster stop. Throw instead; every caller treats a failed read as "unknown, keep the stop".
    const row = Array.isArray(rows) ? rows.find((r) => r?.symbol === symbol && (r.positionSide === 'BOTH' || !r.positionSide)) : undefined;
    const raw = row?.positionAmt;
    const amt = Number(raw);
    const numeric = (typeof raw === 'number' && Number.isFinite(raw)) || (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim()));
    if (!row || !numeric || !Number.isFinite(amt)) {
      throw new Error(`positionRisk: no one-way ${symbol} row with a numeric positionAmt`);
    }
    return {
      symbol,
      positionAmt: amt,
      entryPrice: num(row?.entryPrice),
      markPrice: num(row?.markPrice),
      unRealizedProfit: num(row?.unRealizedProfit),
      positionSide: String(row?.positionSide ?? 'BOTH'),
    };
  }

  private toOrder(b: any): OrderResult {
    return {
      orderId: num(b.orderId),
      clientOrderId: String(b.clientOrderId ?? ''),
      status: String(b.status ?? ''),
      executedQty: num(b.executedQty),
      origQty: num(b.origQty),
      avgPrice: num(b.avgPrice),
      updateTime: num(b.updateTime),
      raw: b,
    };
  }

  /** Plain MARKET order (used only by the round-trip script to open the test position). */
  async marketOpen(symbol: string, side: Side, quantity: string, clientId: string): Promise<OrderResult> {
    const params = { symbol, side, type: 'MARKET', quantity, newClientOrderId: clientId, newOrderRespType: 'RESULT' };
    try {
      const b = await this.request('POST', '/fapi/v1/order', params);
      this.evidence('open-market', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: params, response: b, exchangeDate: exchangeDateOf(b) });
      return await this.withFillPrice(symbol, this.toOrder(b));
    } catch (e) {
      this.evidence('open-market-error', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: params, error: errInfo(e) });
      throw e;
    }
  }

  /** The close: reduce-only MARKET with a deterministic client id (idempotent per rule + bar). */
  async reduceOnlyClose(symbol: string, side: Side, quantity: string, clientId: string): Promise<OrderResult> {
    const params = { symbol, side, type: 'MARKET', quantity, reduceOnly: 'true', newClientOrderId: clientId, newOrderRespType: 'RESULT' };
    try {
      const b = await this.request('POST', '/fapi/v1/order', params);
      this.evidence('close-reduce-only', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: params, response: b, exchangeDate: exchangeDateOf(b) });
      return await this.withFillPrice(symbol, this.toOrder(b));
    } catch (e) {
      this.evidence('close-reduce-only-error', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: params, error: errInfo(e) });
      throw e;
    }
  }

  /**
   * Testnet's newOrderRespType=RESULT response carries no avgPrice (measured 2026-11-29, evidence/orders/*close-reduce-only.json).
   * When a filled order comes back without one, read it from GET /fapi/v1/order (same client id) and keep that response as evidence.
   */
  private async withFillPrice(symbol: string, o: OrderResult): Promise<OrderResult> {
    if (o.avgPrice > 0 || o.executedQty <= 0) return o;
    try {
      const q = await this.queryOrder(symbol, o.clientOrderId);
      if (q) {
        this.evidence('order-query-fill-price', { endpoint: 'GET /fapi/v1/order', host: this.baseUrl, request: { symbol, origClientOrderId: o.clientOrderId }, response: q.raw, exchangeDate: exchangeDateOf(q.raw) });
        return { ...o, avgPrice: q.avgPrice, status: q.status || o.status, executedQty: q.executedQty || o.executedQty };
      }
    } catch {
      /* fill price is display-only; the order itself succeeded */
    }
    return o;
  }

  /** Query-before-retry: null when the exchange has no order with this client id (-2013). */
  async queryOrder(symbol: string, clientId: string): Promise<OrderResult | null> {
    try {
      const b = await this.request('GET', '/fapi/v1/order', { symbol, origClientOrderId: clientId });
      return this.toOrder(b);
    } catch (e) {
      if (e instanceof BinanceError && e.code === -2013) return null;
      throw e;
    }
  }

  /**
   * Disaster stop: STOP_MARKET closePosition=true on MARK_PRICE. Classic /fapi/v1/order first; on refusal,
   * /fapi/v1/algoOrder (algoType=CONDITIONAL, triggerPrice, clientAlgoId; no quantity / reduceOnly — both
   * "cannot be sent with closePosition=true"). Throws only if BOTH refuse; the error lists both attempts.
   */
  async placeDisasterStop(symbol: string, side: Side, stopPrice: string, clientId: string): Promise<DisasterStop> {
    const attempts: DisasterStop['attempts'] = [];
    const classic = { symbol, side, type: 'STOP_MARKET', stopPrice, closePosition: 'true', workingType: 'MARK_PRICE', newClientOrderId: clientId };
    try {
      const b = await this.request('POST', '/fapi/v1/order', classic);
      attempts.push({ endpoint: 'POST /fapi/v1/order', ok: true, id: num(b.orderId) });
      this.evidence('disaster-stop-classic', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: classic, response: b, exchangeDate: exchangeDateOf(b) });
      return { endpoint: 'order', id: num(b.orderId), clientId, stopPrice: num(stopPrice), attempts };
    } catch (e) {
      const info = errInfo(e);
      attempts.push({ endpoint: 'POST /fapi/v1/order', ok: false, code: info.code, msg: info.msg });
      this.evidence('disaster-stop-classic-refused', { endpoint: 'POST /fapi/v1/order', host: this.baseUrl, request: classic, error: info });
      if (e instanceof BinanceError && e.kind !== 'exchange') {
        // Network/timeout: the classic order may exist. Do not double-place; let the caller re-query.
        throw new DisasterStopError('disaster stop: classic endpoint unreachable', attempts, info.code, true);
      }
    }
    const algo = { algoType: 'CONDITIONAL', symbol, side, type: 'STOP_MARKET', triggerPrice: stopPrice, closePosition: 'true', workingType: 'MARK_PRICE', clientAlgoId: clientId };
    try {
      const b = await this.request('POST', '/fapi/v1/algoOrder', algo);
      const id = num(b.algoId);
      attempts.push({ endpoint: 'POST /fapi/v1/algoOrder', ok: true, id });
      this.evidence('disaster-stop-algo', { endpoint: 'POST /fapi/v1/algoOrder', host: this.baseUrl, request: algo, response: b, exchangeDate: exchangeDateOf(b), attempts });
      return { endpoint: 'algoOrder', id, clientId, stopPrice: num(stopPrice), attempts };
    } catch (e) {
      const info = errInfo(e);
      attempts.push({ endpoint: 'POST /fapi/v1/algoOrder', ok: false, code: info.code, msg: info.msg });
      this.evidence('disaster-stop-algo-refused', { endpoint: 'POST /fapi/v1/algoOrder', host: this.baseUrl, request: algo, error: info, attempts });
      throw new DisasterStopError(`disaster stop refused on both endpoints (last: ${info.code} ${info.msg})`, attempts, info.code, e instanceof BinanceError && e.kind !== 'exchange');
    }
  }

  /**
   * Cancels on the endpoint that placed it. -2011 / -2013 ("unknown order") is only reported as alreadyGone after the
   * open-order list confirms the stop is absent (a wrong id would answer the same code and leave a live stop).
   * Measured on testnet: a closePosition algo stop is removed by the exchange once the position is flat.
   */
  async cancelDisasterStop(symbol: string, stop: Pick<DisasterStop, 'endpoint' | 'clientId'>): Promise<{ cancelled: boolean; alreadyGone: boolean }> {
    const path = stop.endpoint === 'order' ? '/fapi/v1/order' : '/fapi/v1/algoOrder';
    const params = stop.endpoint === 'order' ? { symbol, origClientOrderId: stop.clientId } : { clientAlgoId: stop.clientId };
    try {
      const b = await this.request('DELETE', path, params);
      this.evidence(`disaster-stop-cancel-${stop.endpoint}`, { endpoint: `DELETE ${path}`, host: this.baseUrl, request: params, response: b, exchangeDate: exchangeDateOf(b) });
      return { cancelled: true, alreadyGone: false };
    } catch (e) {
      const info = errInfo(e);
      if (e instanceof BinanceError && (e.code === -2011 || e.code === -2013)) {
        const live = await this.stopIsLive(symbol, stop);
        this.evidence(`disaster-stop-cancel-${stop.endpoint}-error`, { endpoint: `DELETE ${path}`, host: this.baseUrl, request: params, error: info, confirmedAbsent: !live });
        if (!live) return { cancelled: false, alreadyGone: true };
        throw e;
      }
      this.evidence(`disaster-stop-cancel-${stop.endpoint}-error`, { endpoint: `DELETE ${path}`, host: this.baseUrl, request: params, error: info });
      throw e;
    }
  }

  /** Is this disaster stop still sitting on the exchange? (open conditional/algo orders by client id) */
  async stopIsLive(symbol: string, stop: Pick<DisasterStop, 'endpoint' | 'clientId'>): Promise<boolean> {
    if (stop.endpoint === 'algoOrder') return (await this.openAlgoOrders(symbol)).some((o) => o.clientAlgoId === stop.clientId);
    return (await this.openOrders(symbol)).some((o) => o.clientOrderId === stop.clientId);
  }

  /**
   * After a stop POST whose outcome is unknown (timeout / network), make sure no stop with this client id is left
   * behind on either endpoint. Best effort; returns true when both endpoints confirm absence.
   */
  async cancelStopEverywhere(symbol: string, clientId: string): Promise<boolean> {
    let clean = true;
    for (const endpoint of ['order', 'algoOrder'] as const) {
      try {
        await this.cancelDisasterStop(symbol, { endpoint, clientId });
      } catch {
        clean = false;
      }
    }
    return clean;
  }

  /** Open algo (conditional) orders — used by tests/evidence to show the stop sitting on the exchange. */
  async openAlgoOrders(symbol: string): Promise<any[]> {
    const b = await this.request('GET', '/fapi/v1/openAlgoOrders', { symbol });
    return Array.isArray(b) ? b : (b.orders ?? []);
  }

  async openOrders(symbol: string): Promise<any[]> {
    return (await this.request('GET', '/fapi/v1/openOrders', { symbol })) as any[];
  }

  /** Keyless: last two klines, for the k.x REST fallback. */
  async klines(symbol: string, interval: string, limit = 2, startTime?: number): Promise<any[][]> {
    return (await this.request('GET', '/fapi/v1/klines', { symbol, interval, limit, startTime }, false)) as any[][];
  }
}

export class DisasterStopError extends Error {
  constructor(
    message: string,
    readonly attempts: DisasterStop['attempts'],
    readonly code: number | null,
    /** true when a request may have reached the exchange (timeout / network): the caller must clean up the client id. */
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = 'DisasterStopError';
  }
}

export function errInfo(e: unknown): { code: number | null; msg: string; kind: string; httpStatus: number | null; exchangeDate: string | null } {
  if (e instanceof BinanceError) return { code: e.code, msg: e.message, kind: e.kind, httpStatus: e.httpStatus, exchangeDate: e.exchangeDate };
  return { code: null, msg: (e as Error)?.message ?? String(e), kind: 'unknown', httpStatus: null, exchangeDate: null };
}
