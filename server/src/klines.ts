import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { TESTNET_REST, TESTNET_WS } from './config.js';
import { boundaryOf, barOpenAt, INTERVAL_MS, KX_FALLBACK_MS, type ClosedBar, type Interval } from './engine.js';

export interface Tick {
  price: number;
  openTime: number;
  closeTime: number;
  closed: boolean;
}

export interface KlineWatcherOptions {
  symbol: string;
  interval: Interval;
  /** Exchange clock (offset-corrected). */
  now: () => number;
  /** Testing / evidence: never open the WebSocket, decide every bar from the REST row. */
  disableWs?: boolean;
  wsBase?: string;
  restBase?: string;
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocketLike;
}

export interface WebSocketLike {
  on(event: 'open' | 'close' | 'error' | 'message', fn: (...args: any[]) => void): unknown;
  close(): void;
}

/** Parse one kline stream message. Exported for tests. */
export function parseKlineMessage(raw: string): { tick: Tick; bar: ClosedBar | null } | null {
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  const k = m?.k ?? m?.data?.k;
  if (!k) return null;
  const tick: Tick = { price: Number(k.c), openTime: Number(k.t), closeTime: Number(k.T), closed: k.x === true };
  if (!Number.isFinite(tick.price)) return null;
  return { tick, bar: tick.closed ? { openTime: tick.openTime, close: tick.price, source: 'ws' } : null };
}

/** Pick the closed row for `openTime` from a /fapi/v1/klines response. Exported for tests. */
export function closedRowFromRest(rows: any[][], openTime: number, interval: Interval, now: number): ClosedBar | null {
  for (const r of rows) {
    if (Number(r[0]) === openTime && boundaryOf(openTime, interval) <= now) return { openTime, close: Number(r[4]), source: 'rest' };
  }
  return null;
}

/**
 * One testnet kline stream per (symbol, interval). Emits:
 *   'tick'  (Tick)      every stream message (≈ every 250 ms on testnet)
 *   'close' (ClosedBar) once per bar — from k.x=true, or from the REST row if k.x has not arrived 3 s after the boundary
 *   'status' ({ws: 'open'|'closed'|'disabled', fallbacks})
 */
export class KlineWatcher extends EventEmitter {
  readonly symbol: string;
  readonly interval: Interval;
  private readonly opts: KlineWatcherOptions;
  private ws: WebSocketLike | null = null;
  private stopped = false;
  private reconnectMs = 500;
  private emitted = new Set<number>();
  private fallbackTimer: NodeJS.Timeout | null = null;
  lastTick: Tick | null = null;
  fallbacks = 0;
  wsState: 'open' | 'closed' | 'disabled' = 'closed';

  constructor(opts: KlineWatcherOptions) {
    super();
    this.opts = opts;
    this.symbol = opts.symbol;
    this.interval = opts.interval;
  }

  start(): void {
    this.stopped = false;
    if (this.opts.disableWs) {
      this.wsState = 'disabled';
      this.emit('status', { ws: this.wsState, fallbacks: this.fallbacks });
    } else this.connect();
    this.scheduleFallback();
  }

  stop(): void {
    this.stopped = true;
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  private connect(): void {
    const url = `${this.opts.wsBase ?? TESTNET_WS}/ws/${this.symbol.toLowerCase()}@kline_${this.interval}`;
    const ws = this.opts.wsFactory ? this.opts.wsFactory(url) : (new WebSocket(url) as unknown as WebSocketLike);
    this.ws = ws;
    ws.on('open', () => {
      this.reconnectMs = 500;
      this.wsState = 'open';
      this.emit('status', { ws: this.wsState, fallbacks: this.fallbacks });
    });
    ws.on('message', (data: unknown) => this.onMessage(String(data)));
    ws.on('error', () => {});
    ws.on('close', () => {
      this.wsState = 'closed';
      this.emit('status', { ws: this.wsState, fallbacks: this.fallbacks });
      if (this.stopped) return;
      setTimeout(() => !this.stopped && this.connect(), this.reconnectMs);
      this.reconnectMs = Math.min(this.reconnectMs * 2, 10_000);
    });
  }

  /** Public for tests. */
  onMessage(raw: string): void {
    const p = parseKlineMessage(raw);
    if (!p) return;
    this.lastTick = p.tick;
    this.emit('tick', p.tick);
    if (p.bar) this.emitClose(p.bar);
  }

  private emitClose(bar: ClosedBar): void {
    if (this.emitted.has(bar.openTime)) return;
    this.emitted.add(bar.openTime);
    if (this.emitted.size > 500) this.emitted.delete(this.emitted.values().next().value as number);
    this.emit('close', bar);
  }

  /** At every boundary + 3 s: if k.x for the bar that just closed has not arrived, read it over REST. */
  private scheduleFallback(): void {
    if (this.stopped) return;
    const now = this.opts.now();
    const ms = INTERVAL_MS[this.interval];
    const open = barOpenAt(now, this.interval);
    // The previous bar closed at `open`; its REST check is due at open + 3 s. If that has passed, check the current bar.
    let barToCheck = open - ms;
    let due = open + KX_FALLBACK_MS;
    if (due <= now) {
      barToCheck = open;
      due = open + ms + KX_FALLBACK_MS;
    }
    this.fallbackTimer = setTimeout(() => {
      void this.fallbackFor(barToCheck).finally(() => this.scheduleFallback());
    }, Math.max(0, due - now));
  }

  /** Public for tests and the forced-fallback evidence run. */
  async fallbackFor(openTime: number, attempt = 0): Promise<ClosedBar | null> {
    if (this.emitted.has(openTime)) return null;
    try {
      const url = `${this.opts.restBase ?? TESTNET_REST}/fapi/v1/klines?symbol=${this.symbol}&interval=${this.interval}&limit=2`;
      const res = await (this.opts.fetchImpl ?? fetch)(url);
      const rows = (await res.json()) as any[][];
      const bar = closedRowFromRest(rows, openTime, this.interval, this.opts.now());
      if (bar) {
        if (this.emitted.has(openTime)) return null; // k.x won the race while we fetched
        this.fallbacks++;
        this.emitClose(bar);
        return bar;
      }
    } catch {
      /* retried below */
    }
    if (attempt < 3 && !this.stopped) {
      await new Promise((r) => setTimeout(r, 1000));
      return this.fallbackFor(openTime, attempt + 1);
    }
    return null;
  }
}
