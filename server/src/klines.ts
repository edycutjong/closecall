import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { TESTNET_REST, TESTNET_WS } from './config.js';
import { boundaryOf, barOpenAt, FALLBACK_READ_GAPS_MS, INTERVAL_MS, KX_FALLBACK_MS, type ClosedBar, type Interval } from './engine.js';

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
  // The bar id keys the decision, the veto and the client order id: a NaN / off-grid id must never reach decide().
  if (!Number.isFinite(tick.price) || !Number.isSafeInteger(tick.openTime) || !Number.isSafeInteger(tick.closeTime)) return null;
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
 *   'missed' ({openTime, reads}) no k.x and no confirmed fallback close by boundary + ~34 s
 *   'late-kx' ({openTime, restClose, kxClose}) a k.x after a fallback decision, disagreeing
 *   'reconnected' the WebSocket came back (the service catches up on a bar closed while it was down)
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
  private reconnectTimer: NodeJS.Timeout | null = null;
  lastTick: Tick | null = null;
  fallbacks = 0;
  /** The REST reads behind the last fallback decision (for evidence). */
  lastFallbackReads: Array<{ at: number; close: number | null }> = [];
  wsState: 'open' | 'closed' | 'disabled' = 'closed';
  private everOpened = false;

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
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.fallbackTimer = null;
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  private connect(): void {
    const url = `${this.opts.wsBase ?? TESTNET_WS}/ws/${this.symbol.toLowerCase()}@kline_${this.interval}`;
    const ws = this.opts.wsFactory ? this.opts.wsFactory(url) : (new WebSocket(url) as unknown as WebSocketLike);
    this.ws = ws;
    ws.on('open', () => {
      const wasReconnect = this.everOpened;
      this.everOpened = true;
      this.reconnectMs = 500;
      this.wsState = 'open';
      if (wasReconnect) this.emit('reconnected');
      this.emit('status', { ws: this.wsState, fallbacks: this.fallbacks });
    });
    ws.on('message', (data: unknown) => this.onMessage(String(data)));
    ws.on('error', () => {});
    ws.on('close', () => {
      this.wsState = 'closed';
      this.emit('status', { ws: this.wsState, fallbacks: this.fallbacks });
      if (this.stopped) return;
      this.reconnectTimer = setTimeout(() => !this.stopped && this.connect(), this.reconnectMs);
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

  private readonly emittedClose = new Map<number, ClosedBar>();

  private emitClose(bar: ClosedBar): void {
    if (this.emitted.has(bar.openTime)) {
      const first = this.emittedClose.get(bar.openTime);
      // A k.x that lands after the fallback already decided: never silent if it disagrees.
      if (first && first.source === 'rest' && bar.source === 'ws' && first.close !== bar.close) this.emit('late-kx', { openTime: bar.openTime, restClose: first.close, kxClose: bar.close });
      return;
    }
    this.emitted.add(bar.openTime);
    this.emittedClose.set(bar.openTime, bar);
    if (this.emittedClose.size > 500) this.emittedClose.delete(this.emittedClose.keys().next().value as number);
    if (this.emitted.size > 500) this.emitted.delete(this.emitted.values().next().value as number);
    this.emit('close', bar);
  }

  /** At every boundary + 3 s: if k.x for the bar that just closed has not arrived, read it over REST. */
  private lastChecked: number | null = null;

  private scheduleFallback(): void {
    if (this.stopped) return;
    const now = this.opts.now();
    const ms = INTERVAL_MS[this.interval];
    const open = barOpenAt(now, this.interval);
    // The previous bar closed at `open`; its REST check is due at open + 3 s. If that has passed, check the current bar.
    let barToCheck = open - ms;
    let due = open + KX_FALLBACK_MS;
    if (due <= now) {
      // Check time already passed. After a check that overran (slow REST), an undecided previous bar is checked now —
      // never skipped in silence. At start-up (nothing checked yet) the service's catch-up owns that bar.
      if (this.lastChecked !== null && barToCheck > this.lastChecked && !this.emitted.has(barToCheck)) due = now;
      else {
        barToCheck = open;
        due = open + ms + KX_FALLBACK_MS;
      }
    }
    // Bars that fell entirely between two checks (an overrun longer than a bar): say so, never a silent skip.
    if (this.lastChecked !== null) {
      for (let o = Math.max(this.lastChecked + ms, barToCheck - 48 * ms); o < barToCheck; o += ms) {
        if (!this.emitted.has(o)) this.emit('missed', { openTime: o, reads: [], overrun: true });
      }
    }
    this.fallbackTimer = setTimeout(() => {
      this.lastChecked = barToCheck;
      this.fallbackFor(barToCheck)
        .catch(() => {
          /* a listener threw (e.g. disk full while logging): keep the chain alive, the next bar is still checked */
        })
        .finally(() => this.scheduleFallback());
    }, Math.max(0, due - now));
  }

  /** Price of the last aggregate trade in [openTime, boundary). Narrow window first; widen if the bar was quiet. */
  async lastTradeBefore(boundary: number, openTime: number): Promise<number | null> {
    if (this.opts.now() < boundary) return null;
    const f = this.opts.fetchImpl ?? fetch;
    // Widest span = a full hour: start..end(boundary − 1) stays under the endpoint's 1 h limit and, for a 1h bar, now
    // includes its first second (3,599,000 started the window at open + 1 s).
    for (const span of [60_000, 600_000, 3_600_000]) {
      let start = Math.max(openTime, boundary - span);
      let truncated = false;
      for (let page = 0; page < 5; page++) {
        const url = `${this.opts.restBase ?? TESTNET_REST}/fapi/v1/aggTrades?symbol=${this.symbol}&startTime=${start}&endTime=${boundary - 1}&limit=1000`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        let trades: Array<{ p: string; T: number }>;
        try {
          const res = await f(url, { signal: ctrl.signal });
          if (!res.ok) throw new Error(`aggTrades HTTP ${res.status}`); // an error body is not a quiet bar
          trades = (await res.json()) as Array<{ p: string; T: number }>;
        } finally {
          clearTimeout(timer);
        }
        if (!Array.isArray(trades) || !trades.length) break;
        const last = trades[trades.length - 1]!;
        if (trades.length < 1000) return Number(last.p);
        start = Number(last.T); // truncated page: continue from the last trade time
        truncated = true;
      }
      // Widening only helps a quiet window. A busy one that is still truncated after 5 pages would re-read the same
      // trades from further back: give up (null), the next read or k.x decides.
      if (truncated || start <= openTime) break; // or: window already covers the whole bar
    }
    return null;
  }

  /**
   * REST fallback for a bar whose k.x has not arrived by boundary + 3 s. Measured on testnet (P1a): the /fapi/v1/klines
   * row for a just-closed bar can stay stale for 8–13 s (evidence/rest-settle-probe-*.json, fallback-parity-*-settled.json),
   * while the last aggregate trade before the boundary — the close, by definition — matched the settled candle from
   * +1 s. So the fallback reads the last aggTrade in the bar and accepts it when two consecutive reads agree.
   * A k.x arriving meanwhile wins. Public for tests and the forced-fallback evidence run.
   */
  async fallbackFor(openTime: number): Promise<ClosedBar | null> {
    let prev: number | null = null;
    const reads: Array<{ at: number; close: number | null }> = [];
    for (const wait of FALLBACK_READ_GAPS_MS) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      if (this.emitted.has(openTime) || this.stopped) return null;
      let close: number | null = null;
      try {
        close = await this.lastTradeBefore(boundaryOf(openTime, this.interval), openTime);
      } catch {
        close = null;
      }
      reads.push({ at: this.opts.now(), close });
      if (close !== null && prev !== null && close === prev) {
        if (this.emitted.has(openTime)) return null; // k.x won the race while we fetched
        const bar: ClosedBar = { openTime, close, source: 'rest' };
        this.fallbacks++;
        this.lastFallbackReads = reads;
        this.emitClose(bar);
        return bar;
      }
      prev = close;
    }
    this.lastFallbackReads = reads;
    if (!this.emitted.has(openTime) && !this.stopped) this.emit('missed', { openTime, reads });
    return null;
  }
}
