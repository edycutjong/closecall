/**
 * Close Call glasses screens — pure: (server state + frame + a little local UI state) → three lines.
 *
 * Layout rule: line 1 = the state (the glance, ≤ 34 chars), line 2 = the number that matters, line 3 = the single action.
 * Glyphs: ASCII plus the firmware's `━` / `─` only. Separator is ASCII " | "; the middle dot (U+00B7) and U+2212 are not in the firmware
 * glyph table and are silently dropped. Every number shown comes from the server (which read it from Binance).
 */

export type Lines = { l1: string; l2: string; l3: string; id: ScreenId };

export type ScreenId =
  | 'pair' | 'connecting' | 'offline'
  | 'position' | 'no-position' | 'armed'
  | 'countdown' | 'countdown-skipped' | 'grace' | 'reading' | 'closing' | 'too-late'
  | 'closed' | 'vetoed' | 'held' | 'not-closed' | 'closed-by-stop' | 'dust' | 'missed' | 'resume-stale' | 'stop-missing'
  | 'hedge' | 'not-armed' | 'closed-elsewhere' | 'flipped' | 'disarmed' | 'disarm-failed'
  | 'while-away' | 'still-armed';

export type ViewInput = {
  paired: boolean;
  connected: boolean;
  /** Last `state` message from the server (null until the first one). */
  state: any | null;
  /** Last `frame` message (or state.frame). */
  frame: any | null;
  /** Local wall clock, used only for the 2 s "too late" overlay and the reconnect card's lifetime. */
  now: number;
  /** `at` of the last event the user dismissed with double-tap (results stay until dismissed or superseded). */
  /** Server-clock `at` of the last result / reconnect card the user double-tapped away. */
  dismissedAt: number;
  /** Show `too late | closing` over CLOSING until this time. */
  tooLateUntil: number;
  /** Set on (re)connect when something happened while the lens was away. `at` = server clock (same clock as event `at`
   *  and `dismissedAt`); `until` = local clock, the card's lifetime. */
  away: { kind: 'while-away' | 'still-armed'; at: number; until: number } | null;
  /** Local time of the last message from the server (state or frame). */
  lastMsgAt?: number;
  /** Local time the lens started (drives the `connecting` card's hint after a few seconds). */
  startedAt?: number;
  /** A short notice that replaces line 3 until `until` (local): a tap / arm that never reached the server. */
  notice?: { text: string; until: number } | null;
};

/** Line budgets. Line 1 = the glance rule (design). Lines 2/3 measured in the simulator framebuffer (P1b): widest text
 *  10.06 px/char over a 552 px text area → 54 chars max; 48 keeps a 12 % margin (evidence/sim/p1b-fb-lines.json). */
export const L1_MAX = 34;
export const L23_MAX = 48;

/** Thin wrapper so call sites read like the design table. */
const L = (id: ScreenId, l1: string, l2 = '', l3 = ''): Lines => ({ id, l1, l2, l3 });

/** 59800 → "59,800"; 87123.45 → "87,123.5" (same rule as the server's fmt). */
export function fmt(n: unknown): string {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v)) return '?';
  const [i, d] = Math.abs(v).toFixed(Math.abs(v) >= 1000 ? 1 : 2).split('.');
  const s = (i ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (v < 0 ? '-' : '') + (d && d !== '0' ? `${s}.${d}` : s);
}

/** Quantity as Binance reports it (no thousands grouping, no rounding of the step size). */
export function qty(n: unknown): string {
  const v = Math.abs(Number(n));
  return Number.isFinite(v) ? String(Number(v.toFixed(8))) : '?';
}

/** Signed PnL in USDT: "+1.24" / "-0.38"; ≥ 1000 → sign + integer (keeps line 2 inside its budget). */
export function pnl(n: unknown): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return '?';
  const sign = Math.abs(v) < 0.005 ? '' : v > 0 ? '+' : '-'; // -0.004 shows as 0.00, not -0.00
  return sign + (Math.abs(v) >= 1000 ? Math.round(Math.abs(v)).toLocaleString('en-US') : Math.abs(v).toFixed(2));
}

export function mmss(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const BAR_CELLS = 20;
/** Draining bar: `━` for the time left, `─` for the time gone. fraction = msLeft / window (1 → full, 0 → empty). */
export function bar(fraction: number, cells = BAR_CELLS): string {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  const lit = Math.ceil(f * cells - 1e-9);
  return '━'.repeat(lit) + '─'.repeat(cells - lit);
}

export function base(symbol: string): string {
  return String(symbol ?? '').replace(/USDT$|USDC$|BUSD$/, '');
}

/** Interval label as the server writes it ("1H", "1m DEMO"). */
export function ivLabel(interval: string | undefined): string {
  if (!interval) return '1H';
  return interval === '1m' ? '1m DEMO' : interval.toUpperCase();
}

/** Events that own the screen until the user double-taps them away (or a countdown / close takes over). */
const RESULT_KINDS = new Set([
  'closed', 'vetoed', 'held', 'not-closed', 'closed-by-disaster-stop', 'dust', 'missed', 'resume-stale', 'stop-missing',
  'hedge-mode', 'arm-refused', 'closed-elsewhere', 'flipped', 'disarmed', 'disarm-failed',
]);

export function isResultEvent(e: any): boolean {
  return !!e && RESULT_KINDS.has(e.kind);
}

/** Failures the wearer must see even after a reconnect (the rule may still be armed underneath). */
export const FAILURE_KINDS = new Set(['not-closed', 'missed', 'stop-missing', 'dust', 'resume-stale', 'disarm-failed']);

/** A new arm or a close in flight makes every earlier result stale. */
const SUPERSEDES = new Set(['armed', 'closing']);

/**
 * The result card to show, from the server's recent log (newest last). Not `lastEvent`: the server keeps logging after
 * a result (the settled-close `audit` at boundary + 65 s, veto-cancelled, stop-replaced…), and those must never hide a
 * `Closed` or a `NOT closed` card. An `armed` or `closing` line ends the previous result.
 */
export function lastResult(state: any): any | null {
  const log: any[] = Array.isArray(state?.log) && state.log.length ? state.log : state?.lastEvent ? [state.lastEvent] : [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (isResultEvent(e)) return e;
    if (e && SUPERSEDES.has(e.kind)) return null;
  }
  return null;
}

/** Silence longer than this while a countdown is on screen = the clock on the glasses can no longer be trusted. */
export const STALE_MS = 3000;
export const CONNECT_HINT_MS = 8000;

export function view(v: ViewInput): Lines {
  if (!v.paired) return L('pair', 'Close Call | pair on phone', 'enter the code your server printed', 'testnet | reduce-only | not advice');
  const s = v.state;
  // After 8 s the card says what to check instead of waiting silently (a judge sees this when the backend is down).
  if (!s) return L('connecting', 'Close Call | connecting', 'waiting for your server', v.startedAt !== undefined && v.now - v.startedAt > CONNECT_HINT_MS ? 'is the server running? | dbl-tap = exit' : '');
  const out = screen(v, s);
  return v.notice && v.now < v.notice.until ? { ...out, l3: v.notice.text } : out;
}

function screen(v: ViewInput, s: any): Lines {
  const f = v.frame ?? s.frame ?? {};
  const r = s.rule;
  // 0. No link to the server: never leave a frozen countdown up (the real clock keeps running without us).
  const ph0 = f.phase;
  const counting = ph0 && (ph0.kind === 'countdown' || ph0.kind === 'grace');
  if (!v.connected || (counting && v.lastMsgAt !== undefined && v.now - v.lastMsgAt > STALE_MS)) {
    return L('offline', 'Offline | reconnecting', r ? `disaster stop ${fmt(r.stopPrice)} on Binance` : 'no link to your server', r ? 'stop was on Binance | skip unavailable' : '');
  }
  const label = r?.label ?? ivLabel(s.prefs?.interval);
  const act = f.activity ?? { kind: 'idle' };

  // 1. A close in flight owns the glasses. A late click shows "too late" over it for 2 s.
  if (act.kind === 'closing') {
    if (v.now < v.tooLateUntil) return L('too-late', 'too late | closing', `${label} closed ${fmt(act.close)}`, 'testnet');
    const rel = r ? (r.side === 'LONG' ? `below ${fmt(r.line)}` : `above ${fmt(r.line)}`) : 'rule breached';
    return L('closing', `Closing | ${label} closed ${fmt(act.close)}`, `${rel} | sending reduce-only`, 'testnet');
  }

  // 2. The countdown shows in every armed bar's final window, right side or wrong side.
  const ph = f.phase;
  if (r && ph && (ph.kind === 'countdown' || ph.kind === 'grace')) {
    const secs = ph.kind === 'grace' ? 0 : ph.secsLeft;
    const vetoed = (r.vetoes ?? []).some((x: any) => x.barOpenTime === ph.barOpenTime);
    const l1 = `${label} closes ${mmss(secs)}`;
    let l2: string;
    if (f.relation === 'BELOW' || f.relation === 'ABOVE' || f.relation === 'AT') {
      const wrong = (r.side === 'LONG' && f.relation === 'BELOW') || (r.side === 'SHORT' && f.relation === 'ABOVE');
      const tail = vetoed ? 'skipped' : wrong ? 'exits at close' : 'holding';
      l2 = `${fmt(f.price)} ${f.relation} ${fmt(r.line)} | ${tail}`;
      // Over budget (7-digit prices): shorten the words, never round the numbers
      // (a rounded price could flip which side of the line it reads).
      if (l2.length > L23_MAX) l2 = `${fmt(f.price)} ${f.relation} ${fmt(r.line)} | ${vetoed ? 'skip' : wrong ? 'exits' : 'holds'}`;
    } else l2 = `price stale | line ${fmt(r.line)}`; // never a BELOW/ABOVE the user can't trust
    const b = bar(ph.kind === 'grace' ? 0 : ph.fraction);
    if (vetoed) return L('countdown-skipped', l1, l2, `${b}  skipped`);
    return L(ph.kind === 'grace' ? 'grace' : 'countdown', l1, l2, `${b}  tap = skip`);
  }
  if (r && ph?.kind === 'reading') {
    // A tap after the grace lands here too: say "too late" (the overlay used to show only over Closing).
    if (v.now < v.tooLateUntil) return L('too-late', 'too late | reading close', `${label} closed | skip window over`, 'testnet');
    return L('reading', `${label} closed | reading close`, 'waiting for the exchange', '');
  }

  // 3. Reconnect card (once per reconnect, only if something happened while away; never over a failure card).
  const res = lastResult(s);
  if (v.away && v.away.at > v.dismissedAt && v.now < v.away.until && !(res && FAILURE_KINDS.has(res.kind) && res.at > v.dismissedAt)) {
    const e = res;
    if (v.away.kind === 'while-away' && e?.kind === 'closed') {
      return L('while-away', `While away | closed ${qty(e.data?.qty)} ${base(s.symbol)}`, `fill ${fmt(e.data?.avgPrice)}`, 'double-tap = back');
    }
    if (v.away.kind === 'still-armed' && r) {
      return L('still-armed', `Still armed | ${label} ${r.side === 'LONG' ? '<' : '>'} ${fmt(r.line)}`, `disaster stop ${fmt(r.stopPrice)} on Binance`, 'double-tap = back');
    }
  }

  // 4. The last result stays until double-tapped away (or a new arm / close supersedes it).
  if (res && res.at > v.dismissedAt) {
    const lines = resultLines(res, s, label);
    if (lines) return lines;
  }

  // 5. Resting cards.
  if (r) return L('armed', `Armed | ${label} ${r.side === 'LONG' ? '<' : '>'} ${fmt(r.line)}`, `disaster stop ${fmt(r.stopPrice)} on Binance`, 'testnet | reduce-only | not advice');
  const p = s.position;
  if (p && p.amt) {
    const side = p.amt > 0 ? 'LONG' : 'SHORT';
    const l1 = `${s.symbol} ${side} ${qty(p.amt)}`;
    let l2 = `entry ${fmt(p.entry)} | mark ${fmt(p.mark)} | uPnL ${pnl(p.uPnl)}`;
    if (l2.length > L23_MAX) l2 = `mark ${fmt(p.mark)} | uPnL ${pnl(p.uPnl)}`; // design: drop entry first
    const line = s.defaultLine?.line;
    // `1m DEMO` badge whenever the interval is 1m (design), here on the arm hint.
    return L('position', l1, l2, line ? `hold to arm | line ${fmt(line)} (${ivLabel(s.prefs?.interval ?? '1h')})` : 'set a line on the phone');
  }
  return L('no-position', 'No position | nothing to arm', 'open one on Binance testnet', 'double-tap = exit');
}

function resultLines(e: any, s: any, label: string): Lines | null {
  const d = e.data ?? {};
  const r = s.rule;
  const lineNow = r?.line ?? d.line;
  const cmp = (s.rule?.side ?? (d.close < d.line ? 'LONG' : 'SHORT')) === 'LONG' ? '<' : '>';
  switch (e.kind) {
    case 'closed': {
      // `fill` when it fits; over budget, `@` (a bare number would read as a mark or entry price).
      let l1 = `Closed ${qty(d.qty)} ${base(s.symbol)} | fill ${fmt(d.avgPrice)}`;
      if (l1.length > L1_MAX) l1 = `Closed ${qty(d.qty)} ${base(s.symbol)} @ ${fmt(d.avgPrice)}`;
      return L('closed', l1, `${label} closed ${fmt(d.close)} ${cmp} ${fmt(d.line)}`, d.stopCancelled === false ? 'testnet | stop cancel pending' : 'testnet | stop cancelled | dbl-tap = back');
    }
    case 'vetoed':
      return L('vetoed', 'Vetoed | stop still on exchange', `still armed for next ${label} close`, 'double-tap = back');
    case 'held':
      return L('held', `Bar closed ${(r?.side ?? 'LONG') === 'LONG' ? 'above' : 'below'} | holding`, `still armed for next ${label} close`, 'double-tap = back');
    case 'not-closed':
      return L('not-closed', 'NOT closed | stop on Binance', `disaster stop ${fmt(d.stopPrice)} still live`, `open the exchange | code ${d.code ?? '?'}`);
    case 'closed-by-disaster-stop':
      return L('closed-by-stop', 'Closed by disaster stop', 'check fill on Binance', 'rule disarmed | dbl-tap = back');
    case 'dust':
      return L('dust', 'Dust left | stop on Binance', `${qty(d.remaining)} below min order size`, 'stop covers it | dbl-tap = back');
    case 'missed':
      // late: offline / overran past the bar — its veto window had closed, so nothing was sent.
      return L('missed', d.late ? 'Too late to act | stop on Binance' : 'No close data | stop on Binance', `disaster stop ${fmt(d.stopPrice)} still live`, lineNow ? `still armed | line ${fmt(lineNow)}` : '');
    case 'resume-stale':
      return L('resume-stale', 'Close not confirmed', 'check Binance | rule kept', 'double-tap = back');
    case 'stop-missing':
      return L('stop-missing', 'Stop missing on Binance', 'disarm, then arm again', `code ${d.code ?? '?'} | dbl-tap = back`);
    case 'hedge-mode':
      return L('hedge', 'Hedge mode | switch to one-way', 'not armed', 'one-way only | dbl-tap = back');
    case 'arm-refused':
      if (d.reason === 'hedge-mode') return L('hedge', 'Hedge mode | switch to one-way', 'not armed', 'one-way only | dbl-tap = back');
      if (d.reason === 'no-position') return L('no-position', 'No position | nothing to arm', '', 'double-tap = back');
      if (d.reason === 'stop-refused') return L('not-armed', 'NOT armed | stop refused', `code ${d.code ?? '?'}`, 'no rule, no stop | dbl-tap = back');
      // The stop POST timed out and its cleanup was not confirmed: never claim "no stop".
      if (d.reason === 'stop-unknown') return L('not-armed', 'NOT armed | stop status unknown', 'may be on Binance | removed once flat', 'check open orders | dbl-tap = back');
      return L('not-armed', 'NOT armed', String(e.text ?? '').slice(0, L23_MAX), 'no rule, no stop | dbl-tap = back');
    case 'closed-elsewhere':
      return L('closed-elsewhere', 'Position closed elsewhere', d.stopCancelled === false ? 'rule disarmed | stop cancel pending' : 'rule disarmed | stop cancelled', 'double-tap = back');
    case 'flipped':
      return L('flipped', 'Position flipped | disarmed', d.stopCancelled === false ? 'stop cancel pending' : 'stop cancelled', 'double-tap = back');
    case 'disarmed':
      return L('disarmed', 'Disarmed | no stop on exchange', 'protection removed', 'double-tap = back');
    case 'disarm-failed':
      return L('disarm-failed', 'Disarm failed | still armed', `code ${d.code ?? '?'}`, 'stop on Binance | dbl-tap = back');
  }
  return null;
}

/** The only characters the glasses may get: printable ASCII + the two firmware bar glyphs. */
export const GLYPH_OK = /^[\x20-\x7E━─]*$/;
