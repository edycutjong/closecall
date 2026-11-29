import { EventEmitter } from 'node:events';
import { BinanceError, DisasterStopError, type DisasterStop, type OrderResult, type Position, type SymbolFilters } from '../src/binance.js';
import type { ExchangePort } from '../src/actions.js';
import type { ClosedBar, Interval } from '../src/engine.js';
import type { Tick } from '../src/klines.js';

type Step<T> = T | Error | ((...a: any[]) => T | Promise<T>);

/** Scripted exchange for unit tests. Queues per method; when a queue is empty the default behaviour applies. */
export class FakeExchange implements ExchangePort {
  amt = 0.002;
  hedge = false;
  mark = 59_200;
  calls: Array<{ m: string; args: unknown[] }> = [];
  closeQ: Array<Step<OrderResult>> = [];
  queryQ: Array<Step<OrderResult | null>> = [];
  positionQ: Array<Step<number>> = [];
  stopQ: Array<Step<DisasterStop>> = [];
  cancelQ: Array<Step<{ cancelled: boolean; alreadyGone: boolean }>> = [];
  filters: SymbolFilters = { tickSize: 0.1, stepSize: 0.001, minQty: 0.001, pricePrecision: 2, quantityPrecision: 3 };
  nowMs = 0;
  orders = new Map<string, OrderResult>();
  private oid = 1000;

  serverNow() {
    return this.nowMs || Date.now();
  }

  private async run<T>(q: Array<Step<T>>, dflt: () => T | Promise<T>, args: unknown[]): Promise<T> {
    const s = q.shift();
    if (s === undefined) return dflt();
    if (s instanceof Error) throw s;
    if (typeof s === 'function') return (s as any)(...args);
    return s;
  }

  async position(symbol: string): Promise<Position> {
    this.calls.push({ m: 'position', args: [symbol] });
    const amt = await this.run(this.positionQ, () => this.amt, [symbol]);
    return { symbol, positionAmt: amt, entryPrice: 59_000, markPrice: this.mark, unRealizedProfit: 0.4, positionSide: 'BOTH' };
  }
  async isHedgeMode() {
    this.calls.push({ m: 'isHedgeMode', args: [] });
    return this.hedge;
  }
  async symbolFilters() {
    return this.filters;
  }
  fill(clientId: string, qty: number, status = 'FILLED', avgPrice = 59_150): OrderResult {
    const o: OrderResult = { orderId: ++this.oid, clientOrderId: clientId, status, executedQty: qty, origQty: qty, avgPrice, updateTime: this.serverNow(), raw: {} };
    this.orders.set(clientId, o);
    return o;
  }
  async reduceOnlyClose(symbol: string, side: 'BUY' | 'SELL', quantity: string, clientId: string): Promise<OrderResult> {
    this.calls.push({ m: 'reduceOnlyClose', args: [symbol, side, quantity, clientId] });
    return this.run(this.closeQ, () => {
      const q = Number(quantity);
      this.amt = this.amt > 0 ? Math.max(0, +(this.amt - q).toFixed(8)) : Math.min(0, +(this.amt + q).toFixed(8));
      return this.fill(clientId, q);
    }, [symbol, side, quantity, clientId]);
  }
  async queryOrder(symbol: string, clientId: string): Promise<OrderResult | null> {
    this.calls.push({ m: 'queryOrder', args: [symbol, clientId] });
    return this.run(this.queryQ, () => this.orders.get(clientId) ?? null, [symbol, clientId]);
  }
  async placeDisasterStop(symbol: string, side: 'BUY' | 'SELL', stopPrice: string, clientId: string): Promise<DisasterStop> {
    this.calls.push({ m: 'placeDisasterStop', args: [symbol, side, stopPrice, clientId] });
    return this.run(this.stopQ, () => ({
      endpoint: 'algoOrder' as const,
      id: 77,
      clientId,
      stopPrice: Number(stopPrice),
      attempts: [
        { endpoint: 'POST /fapi/v1/order', ok: false, code: -4120 },
        { endpoint: 'POST /fapi/v1/algoOrder', ok: true, id: 77 },
      ],
    }), [symbol, side, stopPrice, clientId]);
  }
  async cancelDisasterStop(symbol: string, stop: Pick<DisasterStop, 'endpoint' | 'clientId'>) {
    this.calls.push({ m: 'cancelDisasterStop', args: [symbol, stop] });
    return this.run(this.cancelQ, () => ({ cancelled: true, alreadyGone: false }), [symbol, stop]);
  }
  async klines(): Promise<any[][]> {
    return [
      [0, '59000', '59900', '58800', '59500'],
      [3_600_000, '59500', '59600', '59400', '59550'],
    ];
  }
  async syncTime() {
    return 0;
  }
  count(m: string) {
    return this.calls.filter((c) => c.m === m).length;
  }
}

export const exErr = (code: number, msg = 'err') => new BinanceError(msg, code, 400, 'exchange');
export const netErr = () => new BinanceError('timeout after 5000 ms', null, null, 'timeout');
export const bothRefused = () =>
  new DisasterStopError('refused', [
    { endpoint: 'POST /fapi/v1/order', ok: false, code: -4120 },
    { endpoint: 'POST /fapi/v1/algoOrder', ok: false, code: -2021 },
  ], -2021);

/** Kline watcher the test drives by hand. */
export class FakeWatcher extends EventEmitter {
  lastTick: Tick | null = null;
  wsState = 'open';
  fallbacks = 0;
  started = false;
  constructor(readonly symbol: string, readonly interval: Interval) {
    super();
  }
  start() {
    this.started = true;
  }
  stop() {
    this.started = false;
  }
  tick(price: number) {
    this.lastTick = { price, openTime: 0, closeTime: 0, closed: false };
    this.emit('tick', this.lastTick);
  }
  close(bar: ClosedBar) {
    this.emit('close', bar);
  }
}
