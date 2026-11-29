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
import { boundaryOf, cancelVeto, decide, GRACE_MS, isBreach, intervalLabel, phaseAt, positionCheck, veto, isInterval, type ClosedBar, type Interval, type Phase } from './engine.js';
import { errInfo, type Position } from './binance.js';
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
}

export interface ServiceOptions {
  exchange: ExchangePort & { klines?(symbol: string, interval: string, limit?: number, startTime?: number): Promise<any[][]>; syncTime?(): Promise<number> };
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
    });
    w.on('close', (b: ClosedBar) => {
      if (b.source === 'ws') this.kxSeenAt.set(b.openTime, this.now());
      void this.onBarClose(b);
    });
    w.on('status', () => this.emit('state'));
    w.on('missed', (m: { openTime: number }) => this.onMissed(m.openTime));
    w.start();
    this.watcher = w;
  }

  /** 15 s positionRisk poll: drives the POSITION card and auto-disarm (gone / flipped). */
  async poll(): Promise<void> {
    try {
      const symbol = this.rule?.symbol ?? this.store.state.prefs.symbol;
      this.position = await this.x.position(symbol);
      this.positionAt = this.now();
      if (this.lastPrice === null && this.position.markPrice) this.lastPrice = this.position.markPrice;
      const r = this.rule;
      if (r && this.activity.kind !== 'closing') {
        const chk = positionCheck(r.side, this.position.positionAmt);
        if (chk !== 'ok') await this.autoDisarm(chk);
      }
      this.emit('state');
    } catch (e) {
      this.emit('error', e);
    }
  }

  private async autoDisarm(chk: 'gone' | 'flipped'): Promise<void> {
    const r = this.rule;
    if (!r) return;
    const res = await disarmRule(this.x, r);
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
    if (!this.x.klines) return null;
    try {
      const rows = await this.x.klines(symbol, '1h', 2);
      const closed = rows[0];
      if (!closed) return null;
      this.preset = { symbol, low: Number(closed[3]), high: Number(closed[2]), at: this.now() };
      return this.preset;
    } catch {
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
  async arm(req: { line?: number; interval?: string; disasterPct?: number; via: 'long-press' | 'menu' | 'phone' }) {
    if (this.rule) return { ok: true as const, rule: this.rule, already: true };
    if (this.activity.kind === 'closing') return { ok: false as const, reason: 'closing', message: 'Close in progress' };
    const prefs = this.store.state.prefs;
    const interval = req.interval ?? prefs.interval;
    if (!isInterval(interval)) return { ok: false as const, reason: 'invalid', message: 'bad interval' };
    if (!this.position) await this.poll();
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
    if (!res.ok) return this.armFail(res.reason, res.message, res.code ?? null, res.attempts);
    this.position = res.position;
    this.store.state.rule = res.rule;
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
    const bar = barOpenTime ?? ph.barOpenTime;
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
  private onMissed(openTime: number): void {
    const r = this.rule;
    if (!r || String(openTime) in r.decided || boundaryOf(openTime, r.interval) <= r.armedAt) return;
    r.decided[String(openTime)] = 'missed';
    this.setResult('missed', 'No close data | stop on Binance', { barOpenTime: openTime, stopPrice: r.stop.stopPrice });
  }

  /** k.x (or REST fallback) → decide → persist → close. Never before boundary + grace. */
  async onBarClose(bar: ClosedBar): Promise<void> {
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
    if (d.action === 'duplicate' || d.action === 'before-arm') return;
    this.store.save(); // decision persisted before any order leaves
    if (bar.source === 'ws') this.scheduleAudit(r, bar, d.action);
    const label = intervalLabel(r.interval);
    if (d.action === 'hold') {
      this.setResult('held', `Bar closed ${r.side === 'LONG' ? 'above' : 'below'} | holding`, { close: d.close, line: r.line, barOpenTime: d.barOpenTime, source: bar.source });
      return;
    }
    if (d.action === 'vetoed') {
      const v = r.vetoes[String(d.barOpenTime)];
      this.setResult('vetoed', 'Vetoed | stop still on exchange', { close: d.close, line: r.line, breach: d.breach, barOpenTime: d.barOpenTime, vetoSource: v?.source, vetoAt: v?.at, source: bar.source });
      return;
    }
    // fire
    const boundary = boundaryOf(d.barOpenTime, r.interval);
    this.activity = { kind: 'closing', barOpenTime: d.barOpenTime, close: d.close, since: now };
    this.store.log('closing', `Closing | ${label} closed ${fmt(d.close)}`, { close: d.close, line: r.line, clientOrderId: d.clientOrderId, source: bar.source }, now);
    this.emit('state');
    const sendAt = this.now();
    let outcome: CloseOutcome;
    try {
      outcome = await executeClose(this.x, r, d.barOpenTime, (ev, data) => this.store.log(`close:${ev}`, ev, data, this.now()));
    } catch (e) {
      outcome = { kind: 'not-closed', code: errInfo(e).code, message: errInfo(e).msg };
    }
    const doneAt = this.now();
    const timing = {
      boundary,
      graceEnd: boundary + GRACE_MS,
      kxSeenAt: this.kxSeenAt.get(d.barOpenTime) ?? null,
      decisionSource: bar.source,
      sendAt,
      doneAt,
      exchangeTime: outcome.kind === 'closed' ? outcome.exchangeTime : null,
      boundaryToOrderAcceptedMs: outcome.kind === 'closed' && outcome.exchangeTime ? outcome.exchangeTime - boundary : null,
    };
    this.writeFireEvidence(r, d, outcome, timing);
    if (outcome.kind === 'not-closed' || outcome.kind === 'dust') {
      // Rule stays on record but the stop is still live on the exchange; keep it armed so the lens shows the stop.
      this.activity = { kind: 'idle' };
      const text = outcome.kind === 'dust' ? 'Dust left | stop on Binance' : 'NOT closed | stop on Binance';
      this.setResult(outcome.kind, text, { ...outcome, stopPrice: r.stop.stopPrice, ...timing });
      if (outcome.kind === 'dust') {
        this.store.state.rule = null;
        this.watcher?.stop();
        this.watcher = null;
        this.store.save();
      }
      return;
    }
    this.store.state.rule = null;
    this.watcher?.stop();
    this.watcher = null;
    const texts: Record<string, string> = {
      closed: outcome.kind === 'closed' ? `Closed ${outcome.qty} ${baseAsset(r.symbol)} | fill ${fmt(outcome.avgPrice)}` : '',
      'closed-by-disaster-stop': 'Closed by disaster stop',
      'closed-elsewhere': 'Position closed elsewhere',
      flipped: 'Position flipped | disarmed',
      'hedge-mode': 'Hedge mode | switch to one-way',
    };
    this.setResult(outcome.kind, texts[outcome.kind] ?? outcome.kind, { ...outcome, close: d.close, line: r.line, ...timing });
    void this.poll();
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
      line: r?.line ?? null,
      side: r?.side ?? null,
      relation: r && this.lastPrice !== null ? (this.lastPrice < r.line ? 'BELOW' : this.lastPrice > r.line ? 'ABOVE' : 'AT') : null,
      activity: this.activity,
    };
  }

  async snapshot() {
    const r = this.rule;
    const prefs = this.store.state.prefs;
    const def = await this.defaultLine();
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
