/**
 * Runtime: one symbol, one rule (narrow + deep). Wires the pure engine to the kline stream, the exchange port and the
 * store, and publishes state/frames for the lens. The server — not the glasses — holds the rule and the timer: the
 * plugin WebView is foreground-bound, and a stop that only works while the phone is awake is not a stop.
 */
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { armRule, disarmRule, executeClose, type ArmedRule, type CloseOutcome, type ExchangePort } from './actions.js';
import { barOpenAt, boundaryOf, cancelVeto, clientOrderId, closeSide, decide, GRACE_MS, INTERVAL_MS, isBreach, intervalLabel, KX_FALLBACK_MS, phaseAt, positionCheck, veto, isInterval, type ClosedBar, type Interval, type Phase } from './engine.js';
import { errInfo, toStep, type Position } from './binance.js';
import { KlineWatcher, type Tick } from './klines.js';
import { Store, type LogEvent } from './store.js';
import { EVIDENCE_DIR } from './evidence.js';

export interface WatcherLike {
  readonly symbol: string;
  readonly interval: Interval;
  lastTick: Tick | null;
  wsState: string;
  fallbacks: number;
  start(): void;
  stop(): void;
  on(ev: 'tick', fn: (t: Tick) => void): unknown;
  on(ev: 'close', fn: (b: ClosedBar) => void): unknown;
  on(ev: 'status', fn: (s: unknown) => void): unknown;
  on(ev: 'missed', fn: (m: { openTime: number }) => void): unknown;
  on(ev: 'late-kx', fn: (m: { openTime: number; restClose: number; kxClose: number }) => void): unknown;
  on(ev: 'reconnected', fn: () => void): unknown;
  fallbackFor?(openTime: number): Promise<ClosedBar | null>;
}

export interface ServiceOptions {
  exchange: ExchangePort & {
    klines?(symbol: string, interval: string, limit?: number, startTime?: number): Promise<any[][]>;
    syncTime?(): Promise<number>;
  };
  store: Store;
  watcherFactory?: (symbol: string, interval: Interval, now: () => number) => WatcherLike;
  /** Write per-fire timing evidence (boundary → order accepted) to build/evidence/fires/. */
  fireEvidence?: boolean;
  pollMs?: number;
  frameMs?: number;
}

export type Activity =
  | { kind: 'idle' }
  | { kind: 'closing'; barOpenTime: number; close: number; since: number }
  | { kind: 'result'; outcome: string; at: number; data: Record<string, unknown> };

export interface PresetLine {
  line: number;
  source: 'user' | 'preset-low' | 'preset-high';
  label: string;
}

export class CloseCallService extends EventEmitter {
  readonly x: ServiceOptions['exchange'];
  readonly store: Store;
  private watcher: WatcherLike | null = null;
  private readonly watcherFactory: NonNullable<ServiceOptions['watcherFactory']>;
  private pollTimer: NodeJS.Timeout | null = null;
  private frameTimer: NodeJS.Timeout | null = null;
  private timeTimer: NodeJS.Timeout | null = null;
  private pendingBars = new Map<number, NodeJS.Timeout>();
  private lastFrameKey = '';
  position: Position | null = null;
  positionAt = 0;
  lastPrice: number | null = null;
  lastPriceAt = 0;
  private pollCount = 0;
  private armInFlight: Promise<any> | null = null;
  private presetFailedAt = 0;
  private checkingStop = false;
  private stopMisses = 0;
  private goneReads = 0;
  private pollInFlight: Promise<void> | null = null;
  activity: Activity = { kind: 'idle' };
  private preset: { symbol: string; low: number; high: number; at: number } | null = null;
  private readonly opts: ServiceOptions;
  private readonly kxSeenAt = new Map<number, number>();

  constructor(opts: ServiceOptions) {
    super();
    this.opts = opts;
    this.x = opts.exchange;
    this.store = opts.store;
    this.watcherFactory = opts.watcherFactory ?? ((symbol, interval, now) => new KlineWatcher({ symbol, interval, now }));
  }

  /** EventEmitter throws on an unheard 'error': reporting must never abort the close path. */
  private reportError(e: unknown): void {
    if (this.listenerCount('error') > 0) this.emit('error', e);
  }

  get rule(): ArmedRule | null {
    return this.store.state.rule;
  }

  now(): number {
    return this.x.serverNow();
  }

  async start(): Promise<void> {
    await this.x.syncTime?.().catch(() => 0);
    this.timeTimer = setInterval(() => void this.x.syncTime?.().catch(() => 0), 5 * 60_000);
    if (this.rule) {
      this.store.log('restored', `Still armed | ${intervalLabel(this.rule.interval)} ${this.rule.side === 'LONG' ? '<' : '>'} ${fmt(this.rule.line)}`, { ruleId: this.rule.id });
      this.startWatcher(this.rule.symbol, this.rule.interval);
      await this.resumePendingFire();
      void this.checkStop();
    }
    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollMs ?? 15_000);
    this.frameTimer = setInterval(() => this.frame(), this.opts.frameMs ?? 250);
    void this.poll();
  }

  stop(): void {
    for (const t of [this.pollTimer, this.frameTimer, this.timeTimer]) if (t) clearInterval(t);
    for (const t of this.pendingBars.values()) clearTimeout(t);
    this.pendingBars.clear();
    this.watcher?.stop();
    this.watcher = null;
  }

  private startWatcher(symbol: string, interval: Interval): void {
    if (this.watcher && this.watcher.symbol === symbol && this.watcher.interval === interval) return;
    this.watcher?.stop();
    const w = this.watcherFactory(symbol, interval, () => this.now());
    w.on('tick', (t: Tick) => {
      this.lastPrice = t.price;
      this.lastPriceAt = this.now();
    });
    w.on('close', (b: ClosedBar) => {
      if (b.source === 'ws') {
        this.kxSeenAt.set(b.openTime, this.now());
        if (this.kxSeenAt.size > 500) this.kxSeenAt.delete(this.kxSeenAt.keys().next().value as number);
      }
      void this.onBarClose(b);
    });
    w.on('status', () => this.emit('state'));
    // These two write to disk. A throw here (disk full) would surface inside the WS message handler or the fallback
    // chain and take the daemon down; report it instead — the exchange-held stop still protects.
    w.on('missed', (m: { openTime: number; overrun?: boolean }) => {
      try {
        this.onMissed(m.openTime, m.overrun === true);
      } catch (e) {
        this.reportError(e);
      }
    });
    w.on('late-kx', (m) => {
      try {
        this.store.log('late-kx', 'late k.x disagrees with the fallback close', { ...m }, this.now());
      } catch (e) {
        this.reportError(e);
      }
    });
    w.on('reconnected', () => this.catchUp());
    w.start();
    this.watcher = w;
    this.catchUp();
  }

  /** 15 s positionRisk poll: drives the POSITION card and auto-disarm (gone / flipped). */
  /** One read at a time: a caller arriving mid-read (arm gesture, start) shares it instead of racing it. */
  poll(): Promise<void> {
    if (this.pollInFlight) return this.pollInFlight;
    const p = this.pollInner().finally(() => {
      this.pollInFlight = null;
    });
    this.pollInFlight = p;
    return p;
  }

  private async pollInner(): Promise<void> {
    try {
      const symbol = this.rule?.symbol ?? this.store.state.prefs.symbol;
      this.position = await this.x.position(symbol);
      this.positionAt = this.now();
      if (this.lastPrice === null && this.position.markPrice) this.lastPrice = this.position.markPrice;
      const r = this.rule;
      if (r && this.activity.kind !== 'closing') {
        const chk = positionCheck(r.side, this.position.positionAmt);
        // 'gone' cancels the disaster stop, so it needs two consecutive flat reads (normally one poll, 15 s, apart), like
        // the stop check's two misses; one odd read must never strip protection. 'flipped' needs a non-zero opposite
        // amount: act at once. A failed read neither counts nor resets.
        this.goneReads = chk === 'gone' ? this.goneReads + 1 : 0;
        if (chk === 'flipped' || (chk === 'gone' && this.goneReads >= 2)) await this.autoDisarm(chk);
        else if (chk === 'ok' && ++this.pollCount % 4 === 0) await this.checkStop();
      }
      await this.sweepOrphanStops(this.position);
      this.emit('state');
    } catch (e) {
      this.reportError(e);
    }
  }

  private async autoDisarm(chk: 'gone' | 'flipped'): Promise<void> {
    const r = this.rule;
    if (!r) return;
    const res = await disarmRule(this.x, r);
    if (!res.ok) this.addOrphanStop(r, `auto-disarm-${chk}`, false);
    this.store.state.rule = null;
    this.watcher?.stop();
    this.watcher = null;
    const outcome = chk === 'gone' ? 'closed-elsewhere' : 'flipped';
    this.setResult(outcome, chk === 'gone' ? 'Position closed elsewhere | disarmed' : 'Position flipped | disarmed', { stopCancelled: res.ok });
  }

  private setResult(outcome: string, text: string, data: Record<string, unknown> = {}): LogEvent {
    const at = this.now();
    this.activity = { kind: 'result', outcome, at, data };
    const e = this.store.log(outcome, text, data, at);
    this.emit('event', e);
    this.emit('state');
    return e;
  }

  /** Last closed 1H bar's low/high — the labelled preset ("preset — edit it"), a market fact, not advice. */
  async presetLines(symbol: string): Promise<{ low: number; high: number } | null> {
    if (this.preset && this.preset.symbol === symbol && this.now() - this.preset.at < 60_000) return this.preset;
    if (!this.x.klines || this.now() - this.presetFailedAt < 30_000) return null;
    try {
      const rows = await this.x.klines(symbol, '1h', 2);
      const closed = rows[0];
      if (!closed) return null;
      this.preset = { symbol, low: Number(closed[3]), high: Number(closed[2]), at: this.now() };
      return this.preset;
    } catch {
      this.presetFailedAt = this.now();
      return null;
    }
  }

  /** Smart default: the last line the user set for this symbol + side, else the Last 1H low (long) / high (short) preset. */
  async defaultLine(): Promise<PresetLine | null> {
    const symbol = this.store.state.prefs.symbol;
    const amt = this.position?.positionAmt ?? 0;
    if (!amt) return null;
    const side = amt > 0 ? 'LONG' : 'SHORT';
    const user = this.store.state.prefs.lines[`${symbol}:${side}`];
    if (user) return { line: user, source: 'user', label: 'your line' };
    const p = await this.presetLines(symbol);
    if (!p) return null;
    return side === 'LONG' ? { line: p.low, source: 'preset-low', label: 'Last 1H low (preset - edit it)' } : { line: p.high, source: 'preset-high', label: 'Last 1H high (preset - edit it)' };
  }

  setPrefs(p: { symbol?: string; interval?: string; disasterPct?: number; line?: number; side?: 'LONG' | 'SHORT' }): { ok: boolean; error?: string } {
    const prefs = this.store.state.prefs;
    if (p.symbol !== undefined) {
      if (!/^[A-Z0-9]{4,20}$/.test(p.symbol)) return { ok: false, error: 'bad symbol' };
      if (this.rule) return { ok: false, error: 'disarm before changing symbol' };
      prefs.symbol = p.symbol;
    }
    if (p.interval !== undefined) {
      if (!isInterval(p.interval)) return { ok: false, error: 'interval must be 1m, 1h, 4h or 1d' };
      prefs.interval = p.interval;
    }
    if (p.disasterPct !== undefined) {
      if (!(p.disasterPct > 0 && p.disasterPct <= 20)) return { ok: false, error: 'disaster distance must be between 0 and 20 %' };
      prefs.disasterPct = p.disasterPct;
    }
    if (p.line !== undefined) {
      if (!(p.line > 0)) return { ok: false, error: 'line must be positive' };
      const side = p.side ?? ((this.position?.positionAmt ?? 0) < 0 ? 'SHORT' : 'LONG');
      prefs.lines[`${prefs.symbol}:${side}`] = p.line;
    }
    this.store.save();
    this.emit('state');
    return { ok: true };
  }

  /** All three arm paths (long press, menu, phone button) land here. Idempotent: an armed rule is returned as-is. */
  arm(req: { line?: number; interval?: string; disasterPct?: number; via: 'long-press' | 'menu' | 'phone' }) {
    // One arm at a time: a long press and the phone button together must not place two stops.
    if (this.armInFlight) return this.armInFlight.then((r: any) => (r?.ok ? { ...r, already: true } : r));
    const p = this.armInner(req).finally(() => {
      this.armInFlight = null;
    });
    this.armInFlight = p;
    return p;
  }

  private async armInner(req: { line?: number; interval?: string; disasterPct?: number; via: 'long-press' | 'menu' | 'phone' }) {
    if (this.rule) return { ok: true as const, rule: this.rule, already: true };
    if (this.activity.kind === 'closing') return { ok: false as const, reason: 'closing', message: 'Close in progress' };
    const prefs = this.store.state.prefs;
    const interval = req.interval ?? prefs.interval;
    if (!isInterval(interval)) return { ok: false as const, reason: 'invalid', message: 'bad interval' };
    // An explicit arm gesture reads the position fresh (the cached one can be 15 s old: a position opened a moment ago
    // must not answer "No position").
    if (!this.position || this.now() - this.positionAt > 2_000) await this.poll();
    let line = req.line;
    if (line === undefined) line = (await this.defaultLine())?.line;
    if (line === undefined) {
      if (!this.position?.positionAmt) return this.armFail('no-position', 'No position | nothing to arm');
      return this.armFail('invalid', 'no line set');
    }
    const res = await armRule(this.x, {
      symbol: prefs.symbol,
      line,
      interval,
      disasterPct: req.disasterPct ?? prefs.disasterPct,
      ruleId: randomBytes(5).toString('hex'),
    });
    if (!res.ok) {
      if (res.reason === 'stop-unknown' && res.stopClientId) {
        // A stop may sit on the exchange with no rule behind it: hand it to the orphan janitor on both endpoints. Kept
        // while the position is open (a closePosition stop can only protect it), removed once flat.
        for (const endpoint of ['order', 'algoOrder'] as const) {
          this.store.state.orphanStops.push({ symbol: prefs.symbol, stop: { endpoint, clientId: res.stopClientId, stopPrice: res.stopPrice ?? 0 }, reason: 'arm-outcome-unknown', keepWhileOpen: true, since: this.now() });
        }
      }
      return this.armFail(res.reason, res.message, res.code ?? null, res.attempts);
    }
    this.position = res.position;
    this.store.state.rule = res.rule;
    this.stopMisses = 0; // a miss counted against an earlier rule's stop must not count against this one
    this.goneReads = 0;
    // The new rule's stop now protects this position: leftover stops for the symbol (an unconfirmed earlier arm, an
    // earlier rule's replaced stop) must not sit beside it at an old price — the janitor removes them on the next poll.
    for (const o of this.store.state.orphanStops) if (o.symbol === res.rule.symbol) o.keepWhileOpen = false;
    prefs.lines[`${prefs.symbol}:${res.rule.side}`] = line;
    this.activity = { kind: 'idle' };
    const e = this.store.log('armed', `Armed | ${intervalLabel(interval)} ${res.rule.side === 'LONG' ? '<' : '>'} ${fmt(line)}`, {
      via: req.via,
      ruleId: res.rule.id,
      stopPrice: res.rule.stop.stopPrice,
      stopEndpoint: res.rule.stop.endpoint,
      stopId: res.rule.stop.id,
      attempts: res.rule.stop.attempts,
    }, this.now());
    this.emit('event', e);
    this.startWatcher(res.rule.symbol, res.rule.interval);
    this.emit('state');
    return { ok: true as const, rule: res.rule, already: false };
  }

  private armFail(reason: string, message: string, code: number | null = null, attempts?: unknown) {
    const e = this.store.log('arm-refused', message, { reason, code, attempts }, this.now());
    this.emit('event', e);
    this.emit('state');
    return { ok: false as const, reason, message, code };
  }

  async disarm(via: string) {
    const r = this.rule;
    if (!r) return { ok: true, already: true };
    if (this.activity.kind === 'closing') return { ok: false, message: 'Close in progress' };
    const res = await disarmRule(this.x, r);
    if (!res.ok) {
      this.store.log('disarm-failed', `Disarm failed | code ${res.code ?? '?'}`, { ...res }, this.now());
      this.emit('state');
      return { ok: false, message: res.message, code: res.code };
    }
    this.store.state.rule = null;
    this.watcher?.stop();
    this.watcher = null;
    this.setResult('disarmed', 'Disarmed | no stop on exchange', { via, alreadyGone: res.alreadyGone });
    return { ok: true, already: false };
  }

  /** Glasses click and phone fallback share this one path (same window, same grace, same idempotency). */
  veto(source: 'glasses' | 'phone', barOpenTime?: number) {
    const r = this.rule;
    const now = this.now();
    if (!r) return { ok: false, reason: 'not-armed' as const };
    if (this.activity.kind === 'closing') return { ok: false, reason: 'too-late' as const, text: 'too late | closing' };
    const ph = phaseAt(r, now);
    if (barOpenTime !== undefined && barOpenTime !== ph.barOpenTime) {
      const late = String(barOpenTime) in r.decided || (Number.isSafeInteger(barOpenTime) && now >= boundaryOf(barOpenTime, r.interval) + GRACE_MS && barOpenTime < ph.barOpenTime);
      return late ? { ok: false, reason: 'too-late' as const, text: 'too late | closing', serverNow: now } : { ok: false, reason: 'bad-bar' as const, serverNow: now };
    }
    const bar = ph.barOpenTime;
    const res = veto(r, bar, now, source);
    if (res.ok) {
      this.store.save();
      const e = this.store.log('veto', `Veto accepted | ${source}`, { barOpenTime: bar, at: now, msBeforeCutoff: boundaryOf(bar, r.interval) + GRACE_MS - now, source }, now);
      this.emit('event', e);
      this.emit('state');
    }
    return { ...res, text: res.ok ? 'Skip this close | veto in' : res.reason === 'too-late' ? 'too late | closing' : undefined, serverNow: now };
  }

  cancelVeto(barOpenTime?: number) {
    const r = this.rule;
    if (!r) return { ok: false, reason: 'not-armed' };
    const bar = barOpenTime ?? phaseAt(r, this.now()).barOpenTime;
    const res = cancelVeto(r, bar, this.now());
    if (res.ok) {
      this.store.log('veto-cancelled', 'Veto cancelled | menu gesture', { barOpenTime: bar }, this.now());
      this.emit('state');
    }
    return res;
  }

  /** No k.x and no settled REST row: say so (never a silent skip). The exchange-held disaster stop still protects. */
  private onMissed(openTime: number, late = false): void {
    const r = this.rule;
    if (!r || String(openTime) in r.decided || boundaryOf(openTime, r.interval) <= r.armedAt) return;
    r.decided[String(openTime)] = 'missed';
    // late = we were offline / overran past this bar (its data may exist, it was not read in time); else no data at all.
    this.setResult('missed', late ? 'Too late to act | stop on Binance' : 'No close data | stop on Binance', { barOpenTime: openTime, stopPrice: r.stop.stopPrice, ...(late ? { late: true } : {}) });
  }

  /** k.x (or REST fallback) → decide → persist → close. Never before boundary + grace. Never throws. */
  async onBarClose(bar: ClosedBar): Promise<void> {
    try {
      await this.onBarCloseInner(bar);
    } catch (e) {
      this.reportError(e);
      try {
        this.store.log('engine-error', `engine error | ${errInfo(e).msg}`, { barOpenTime: bar.openTime });
      } catch {
        /* disk full etc.: the exchange-held stop still protects */
      }
    }
  }

  private async onBarCloseInner(bar: ClosedBar): Promise<void> {
    const r = this.rule;
    if (!r) return;
    const now = this.now();
    const d = decide(r, bar, now);
    if (d.action === 'wait') {
      if (!this.pendingBars.has(bar.openTime)) {
        this.pendingBars.set(bar.openTime, setTimeout(() => {
          this.pendingBars.delete(bar.openTime);
          void this.onBarClose(bar);
        }, Math.max(1, d.until - now)));
      }
      return;
    }
    if (d.action === 'duplicate' || d.action === 'before-arm' || d.action === 'invalid') return;
    if (d.action === 'late') {
      this.setResult('missed', 'Too late to act | stop on Binance', { barOpenTime: d.barOpenTime, close: d.close, late: true, stopPrice: r.stop.stopPrice, source: bar.source });
      return;
    }
    if (d.action === 'fire') {
      // Persist the intent BEFORE any order leaves: a crash between here and the outcome is resumed on start.
      this.store.state.pendingFire = { ruleId: r.id, barOpenTime: d.barOpenTime, clientOrderId: d.clientOrderId, close: d.close, source: bar.source, at: now };
    }
    try {
      this.store.save();
    } catch (e) {
      // Persistence failed: still act. The close is idempotent by client id; skipping it would leave only the stop.
      this.reportError(e);
    }
    this.scheduleAudit(r, bar, d.action);
    if (d.action === 'hold') {
      this.setResult('held', `Bar closed ${r.side === 'LONG' ? 'above' : 'below'} | holding`, { close: d.close, line: r.line, barOpenTime: d.barOpenTime, source: bar.source });
      return;
    }
    if (d.action === 'vetoed') {
      const v = r.vetoes[String(d.barOpenTime)];
      this.setResult('vetoed', 'Vetoed | stop still on exchange', { close: d.close, line: r.line, breach: d.breach, barOpenTime: d.barOpenTime, vetoSource: v?.source, vetoAt: v?.at, source: bar.source });
      return;
    }
    await this.fire(r, d.barOpenTime, d.close, bar.source, d);
  }

  /** The close itself (also the crash-resume path). activity never stays 'closing'. */
  private async fire(r: ArmedRule, barOpenTime: number, close: number, source: ClosedBar['source'], decision: unknown, resumed = false): Promise<void> {
    const boundary = boundaryOf(barOpenTime, r.interval);
    const now = this.now();
    const cid = clientOrderId(r.id, barOpenTime);
    const sendAt = this.now();
    let outcome: CloseOutcome;
    try {
      this.activity = { kind: 'closing', barOpenTime, close, since: now };
      this.emit('state');
      try {
        this.store.log('closing', `Closing | ${intervalLabel(r.interval)} closed ${fmt(close)}`, { close, line: r.line, clientOrderId: cid, source, resumed }, now);
      } catch {
        /* logging must never block the close */
      }
      const prior = resumed ? await this.x.queryOrder(r.symbol, cid).catch(() => undefined) : null;
      if (prior && prior.executedQty > 0) {
        // The order went out before the crash. Finish from the exchange's record; never re-send blind. "Closed" only
        // when the position reads flat; a remainder or an unreadable position keeps the rule and the stop.
        const pos = await this.x.position(r.symbol).catch(() => null);
        if (pos?.positionAmt === 0) {
          const stopCancelled = (await disarmRule(this.x, r)).ok;
          outcome = { kind: 'closed', qty: prior.executedQty, avgPrice: prior.avgPrice, orderId: prior.orderId, clientOrderId: cid, exchangeTime: prior.updateTime, stopCancelled };
        } else {
          const message = pos
            ? `resume: order filled ${prior.executedQty}, ${Math.abs(pos.positionAmt)} still open; stop still on Binance`
            : `resume: order filled ${prior.executedQty}, position unknown; stop still on Binance`;
          outcome = { kind: 'not-closed', code: null, message };
        }
      } else if (resumed && prior === undefined) {
        outcome = { kind: 'not-closed', code: null, message: 'resume: order status unknown (query failed); stop still on Binance' };
      } else {
        outcome = await executeClose(this.x, r, barOpenTime, (ev, data) => this.store.log(`close:${ev}`, ev, data, this.now()));
      }
    } catch (e) {
      outcome = { kind: 'not-closed', code: errInfo(e).code, message: errInfo(e).msg };
    } finally {
      if (this.activity.kind === 'closing') this.activity = { kind: 'idle' };
    }
    const doneAt = this.now();
    const accepted = outcome.kind === 'closed' && outcome.exchangeTime ? outcome.exchangeTime : null;
    const timing = {
      boundary,
      graceEnd: boundary + GRACE_MS,
      kxSeenAt: this.kxSeenAt.get(barOpenTime) ?? null,
      decisionSource: source,
      sendAt,
      doneAt,
      exchangeTime: accepted,
      /** grace end → exchange accepted: the latency the product adds after the veto window closes. */
      graceEndToOrderAcceptedMs: accepted ? accepted - boundary - GRACE_MS : null,
      /** boundary → accepted: includes the mandatory 1,000 ms grace (and, on fallback bars, the REST confirmation wait). */
      boundaryToOrderAcceptedMs: accepted ? accepted - boundary : null,
    };
    this.store.state.pendingFire = null;
    try {
      this.writeFireEvidence(r, decision, outcome, timing);
    } catch {
      /* evidence is best-effort; the order outcome is logged below */
    }
    if (outcome.kind === 'not-closed') {
      // Rule stays armed on record: the disaster stop is still live on the exchange and the lens must say so.
      this.setResult(outcome.kind, 'NOT closed | stop on Binance', { ...outcome, stopPrice: r.stop.stopPrice, ...timing });
      return;
    }
    this.store.state.rule = null;
    this.watcher?.stop();
    this.watcher = null;
    if (outcome.kind === 'dust') {
      // The closePosition stop covers the dust: keep it while the position is open, clear it once flat.
      this.addOrphanStop(r, 'dust', true);
      this.setResult('dust', 'Dust left | stop on Binance', { ...outcome, stopPrice: r.stop.stopPrice, ...timing });
      return;
    }
    // Stop not confirmed cancelled: remove it only once the position reads flat (it may still be the only protection),
    // except after a flip / hedge switch, where a closePosition stop for the old side must go regardless.
    if ('stopCancelled' in outcome && !outcome.stopCancelled) this.addOrphanStop(r, `after-${outcome.kind}`, outcome.kind !== 'flipped' && outcome.kind !== 'hedge-mode');
    const texts: Record<string, string> = {
      closed: outcome.kind === 'closed' ? `Closed ${outcome.qty} ${baseAsset(r.symbol)} | fill ${fmt(outcome.avgPrice)}` : '',
      'closed-by-disaster-stop': 'Closed by disaster stop',
      'closed-elsewhere': 'Position closed elsewhere',
      flipped: 'Position flipped | disarmed',
      'hedge-mode': 'Hedge mode | switch to one-way',
    };
    this.setResult(outcome.kind, texts[outcome.kind] ?? outcome.kind, { ...outcome, close, line: r.line, ...timing });
    void this.poll();
  }

  /** A stop the exchange may still hold with no rule behind it. Retried every poll until confirmed gone. */
  private addOrphanStop(r: ArmedRule, reason: string, keepWhileOpen: boolean): void {
    this.store.state.orphanStops.push({ symbol: r.symbol, stop: { endpoint: r.stop.endpoint, clientId: r.stop.clientId, stopPrice: r.stop.stopPrice }, reason, keepWhileOpen, since: this.now() });
    this.store.save();
  }

  private async sweepOrphanStops(position: Position | null): Promise<void> {
    const list = this.store.state.orphanStops;
    if (!list.length) return;
    const keep: typeof list = [];
    for (const o of list) {
      // Position unknown for this symbol (not the one polled) counts as open: never cancel a stop that may be protecting.
      const open = !position || position.symbol !== o.symbol || position.positionAmt !== 0;
      if (o.keepWhileOpen && open) {
        keep.push(o);
        continue;
      }
      try {
        await this.x.cancelDisasterStop(o.symbol, o.stop);
        this.store.log('orphan-cleared', 'Leftover stop removed', { ...o }, this.now());
      } catch {
        keep.push(o);
      }
    }
    this.store.state.orphanStops = keep;
    this.store.save();
  }

  /** After a crash between "decided: fire" and the outcome: finish the close with the same client id. */
  private async resumePendingFire(): Promise<void> {
    const pf = this.store.state.pendingFire;
    const r = this.rule;
    if (!pf) return;
    if (!r || pf.ruleId !== r.id) {
      this.store.state.pendingFire = null;
      this.store.save();
      return;
    }
    if (!pf.at || this.now() - pf.at > 10 * 60_000) {
      // Too old to act on blind: keep the rule (its stop is still on the exchange) and say so.
      this.store.state.pendingFire = null;
      this.setResult('resume-stale', 'Close not confirmed | check Binance', { ...pf });
      return;
    }
    this.store.log('resume', 'Resuming close after restart', { ...pf }, this.now());
    await this.fire(r, pf.barOpenTime, pf.close, pf.source, { action: 'fire', resumed: true, ...pf }, true);
  }

  /**
   * Is the exchange still holding the rule's disaster stop? Two consecutive misses (listing lag must not double the
   * stop) → re-place it, and keep the old id as an orphan so it is cancelled if it turns out to exist. Refused → loud.
   */
  async checkStop(): Promise<void> {
    const r = this.rule;
    if (!r || !this.x.stopIsLive || this.activity.kind === 'closing' || this.checkingStop) return;
    this.checkingStop = true;
    try {
      let live: boolean;
      try {
        live = await this.x.stopIsLive(r.symbol, r.stop);
      } catch {
        return; // unknown: check again next time
      }
      if (live) {
        this.stopMisses = 0;
        return;
      }
      if (++this.stopMisses < 2) return;
      if (this.rule !== r || (this.activity as Activity).kind === 'closing') return;
      // Fresh read before placing (the cached one can be 15 s old): if the stop just fired, the position is flat and
      // a replacement would be refused and shown as a false "Stop missing". Unknown → try again next time.
      const fresh = await this.x.position(r.symbol).catch(() => null);
      if (!fresh || this.rule !== r) return;
      this.position = fresh;
      this.positionAt = this.now();
      if (positionCheck(r.side, fresh.positionAmt) !== 'ok') return; // poll handles gone/flipped
      try {
        const f = r.filters ?? (await this.x.symbolFilters(r.symbol));
        const stop = await this.x.placeDisasterStop(r.symbol, closeSide(r.side), toStep(r.stop.stopPrice, f.tickSize), `cc-${r.id}-d${(this.now() % 1e6).toString(36)}`);
        this.addOrphanStop(r, 'replaced-missing-stop', true); // old id: cancelled once flat if it exists after all
        if (this.rule !== r) {
          // The rule ended while we were placing: the new stop has no rule either.
          this.store.state.orphanStops.push({ symbol: r.symbol, stop: { endpoint: stop.endpoint, clientId: stop.clientId, stopPrice: stop.stopPrice }, reason: 'replaced-after-rule-ended', keepWhileOpen: true, since: this.now() });
          this.store.save();
          return;
        }
        r.stop = stop;
        this.stopMisses = 0;
        this.store.save();
        const e = this.store.log('stop-replaced', 'Stop was missing | re-placed on Binance', { endpoint: stop.endpoint, id: stop.id, stopPrice: stop.stopPrice }, this.now());
        this.emit('event', e);
        this.emit('state');
      } catch (e) {
        this.setResult('stop-missing', 'Stop missing on Binance | disarm, then arm', { code: errInfo(e).code, msg: errInfo(e).msg });
      }
    } finally {
      this.checkingStop = false;
    }
  }

  /** On watcher start / WS reconnect: decide a bar that closed while we were down (never a silent skip). */
  private catchUp(): void {
    const r = this.rule;
    const w = this.watcher;
    if (!r || !w?.fallbackFor) return;
    const now = this.now();
    const ms = INTERVAL_MS[r.interval];
    const prevOpen = barOpenAt(now, r.interval) - ms;
    // Down for more than one bar: every older undecided bar since the arm is reported (too late to act), oldest first,
    // never fired — its veto window is long gone. The previous bar is still read; decide() refuses to act on it too if
    // it is past LATE_MS. A disaster stop placed at arm time stays on the exchange either way.
    const older: number[] = [];
    for (let o = prevOpen - ms; older.length < 48 && o + ms > r.armedAt; o -= ms) if (!(String(o) in r.decided)) older.unshift(o);
    for (const o of older) {
      try {
        this.onMissed(o, true);
      } catch (e) {
        this.reportError(e);
      }
    }
    const boundary = prevOpen + ms;
    if (boundary <= r.armedAt || String(prevOpen) in r.decided || now - boundary <= KX_FALLBACK_MS) return;
    void w.fallbackFor(prevOpen);
  }

  /**
   * Decision audit. Measured in P1a (evidence/fallback-parity-*-settled.json): the k.x close matched the settled testnet
   * candle on every bar, while a REST row read at boundary + 3 s was stale on several. So the audit compares the
   * decision against the SETTLED row (startTime query at boundary + 65 s). Audit only — the decision already made
   * stands (one decision per bar); a disagreement is logged and kept as evidence.
   */
  private scheduleAudit(r: ArmedRule, bar: ClosedBar, action: string): void {
    if (!this.x.klines) return;
    const due = boundaryOf(bar.openTime, r.interval) + 65_000 - this.now();
    setTimeout(async () => {
      try {
        const rows = await this.x.klines!(r.symbol, r.interval, 1, bar.openTime);
        const row = rows.find((x) => Number(x[0]) === bar.openTime);
        if (!row) return;
        const restClose = Number(row[4]);
        const restBreach = isBreach(r.side, restClose, r.line);
        const wsBreach = isBreach(r.side, bar.close, r.line);
        const rec = { barOpenTime: bar.openTime, ruleId: r.id, side: r.side, line: r.line, kxClose: bar.close, settledClose: restClose, equal: restClose === bar.close, sameDecision: restBreach === wsBreach, action };
        this.store.log('audit', rec.sameDecision ? 'audit | settled close agrees' : 'audit | settled close disagrees', rec, this.now());
        if (this.opts.fireEvidence) {
          mkdirSync(EVIDENCE_DIR, { recursive: true });
          appendFileSync(join(EVIDENCE_DIR, 'decision-audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n');
        }
      } catch {
        /* audit is best-effort */
      }
    }, Math.max(0, due));
  }

  private writeFireEvidence(r: ArmedRule, d: unknown, outcome: CloseOutcome, timing: Record<string, unknown>): void {
    if (!this.opts.fireEvidence) return;
    const dir = join(EVIDENCE_DIR, 'fires');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${r.id}.json`);
    writeFileSync(file, JSON.stringify({ rule: { id: r.id, symbol: r.symbol, side: r.side, line: r.line, interval: r.interval, stop: r.stop }, decision: d, outcome, timing }, null, 2) + '\n');
  }

  phase(): Phase | null {
    return this.rule ? phaseAt(this.rule, this.now()) : null;
  }

  /** Pushes a frame whenever the visible countdown second or phase changes. */
  private frame(): void {
    const ph = this.phase();
    const key = ph ? `${ph.kind}:${ph.barOpenTime}:${'secsLeft' in ph ? ph.secsLeft : ''}` : `none:${this.activity.kind}`;
    if (key === this.lastFrameKey) return;
    this.lastFrameKey = key;
    this.emit('frame', this.frameData(ph));
  }

  frameData(ph = this.phase()) {
    const r = this.rule;
    return {
      type: 'frame' as const,
      serverNow: this.now(),
      graceMs: GRACE_MS,
      phase: ph,
      price: this.lastPrice,
      priceAt: this.lastPriceAt || null,
      /** A price older than 5 s is not shown as BELOW/ABOVE: the user decides the veto on this line. */
      priceStale: !this.lastPriceAt || this.now() - this.lastPriceAt > 5_000,
      line: r?.line ?? null,
      side: r?.side ?? null,
      relation: r && this.lastPrice !== null && this.lastPriceAt && this.now() - this.lastPriceAt <= 5_000 ? (this.lastPrice < r.line ? 'BELOW' : this.lastPrice > r.line ? 'ABOVE' : 'AT') : null,
      activity: this.activity,
    };
  }

  async snapshot() {
    const r = this.rule;
    const prefs = this.store.state.prefs;
    const def = r ? null : await this.defaultLine(); // armed: the line is the rule's; no REST call on the reconnect path
    return {
      type: 'state' as const,
      serverNow: this.now(),
      graceMs: GRACE_MS,
      testnet: true,
      symbol: r?.symbol ?? prefs.symbol,
      prefs: { interval: prefs.interval, disasterPct: prefs.disasterPct },
      position: this.position && { amt: this.position.positionAmt, entry: this.position.entryPrice, mark: this.position.markPrice, uPnl: this.position.unRealizedProfit, at: this.positionAt },
      defaultLine: def,
      rule: r && {
        id: r.id,
        side: r.side,
        line: r.line,
        interval: r.interval,
        label: intervalLabel(r.interval),
        armedAt: r.armedAt,
        stopPrice: r.stop.stopPrice,
        stopEndpoint: r.stop.endpoint,
        vetoes: Object.values(r.vetoes),
      },
      frame: this.frameData(),
      stream: this.watcher ? { ws: this.watcher.wsState, fallbacks: this.watcher.fallbacks } : null,
      orphanStops: this.store.state.orphanStops,
      pendingFire: this.store.state.pendingFire,
      lastEvent: this.store.state.log.at(-1) ?? null,
      log: this.store.state.log.slice(-30),
    };
  }
}

export function fmt(n: number): string {
  if (!Number.isFinite(n)) return '?';
  const [i, d] = n.toFixed(n >= 1000 ? 1 : 2).split('.');
  const s = (i ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return d && d !== '0' ? `${s}.${d}` : s;
}

function baseAsset(symbol: string): string {
  return symbol.replace(/USDT$|USDC$|BUSD$/, '');
}
