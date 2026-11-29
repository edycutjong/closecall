import { describe, expect, it } from 'vitest';
import { bar, fmt, GLYPH_OK, L1_MAX, L23_MAX, mmss, pnl, qty, view, type Lines, type ViewInput } from './screens';
import { awayOnReconnect, doubleTapAction, fmtWait, guardShouldCancel, sessionDismissedAt, shouldClearAway, vetoLanded, vetoNotice, VETO_GUARD_MS } from './guard';
import { CONNECT_HINT_MS, lastResult, STALE_MS } from './screens';

const T = 1_764_400_000_000;
const base = (over: Partial<ViewInput> = {}): ViewInput => ({ paired: true, connected: true, state: null, frame: null, now: T, dismissedAt: 0, tooLateUntil: 0, away: null, ...over });
// Longest realistic content: 6-digit BTC prices with decimals, 5-decimal qty, 4-digit uPnL, 1m DEMO label.
const rule = (o: any = {}) => ({ id: 'r1', side: 'LONG', line: 109_999.9, interval: '1m', label: '1m DEMO', stopPrice: 104_499.9, vetoes: [], ...o });
const st = (o: any = {}) => ({ type: 'state', serverNow: T, symbol: 'BTCUSDT', prefs: { interval: '1m', disasterPct: 5 }, position: { amt: 0.12345, entry: 109_876.5, mark: 109_912.3, uPnl: -1234.56 }, defaultLine: { line: 109_500.1, source: 'user', label: 'your line' }, rule: null, frame: { activity: { kind: 'idle' } }, lastEvent: null, log: [], ...o });
const cd = (secsLeft: number, o: any = {}) => ({ type: 'frame', phase: { kind: 'countdown', barOpenTime: T - 40_000, boundary: T + secsLeft * 1000, msLeft: secsLeft * 1000, secsLeft, fraction: secsLeft / 20 }, price: 109_888.8, relation: 'BELOW', activity: { kind: 'idle' }, ...o });
const ev = (kind: string, data: any = {}, at = T) => ({ at, kind, text: kind, data });

/** Design contract for every screen: line 1 ≤ 34 chars, lines 2/3 ≤ 48 (measured), ASCII + firmware bar glyphs only. */
function contract(l: Lines) {
  expect(l.l1.length, `${l.id} l1 "${l.l1}"`).toBeLessThanOrEqual(L1_MAX);
  expect(l.l2.length, `${l.id} l2 "${l.l2}"`).toBeLessThanOrEqual(L23_MAX);
  expect(l.l3.length, `${l.id} l3 "${l.l3}"`).toBeLessThanOrEqual(L23_MAX);
  for (const s of [l.l1, l.l2, l.l3]) expect(GLYPH_OK.test(s), `${l.id} glyphs "${s}"`).toBe(true);
}

describe('formatters', () => {
  it('fmt groups thousands, keeps one decimal over 1000, drops .0', () => {
    expect(fmt(59800)).toBe('59,800');
    expect(fmt(87123.46)).toBe('87,123.5');
    expect(fmt(0.5)).toBe('0.50'); // same rule as the server's fmt
    expect(fmt(-1234.5)).toBe('-1,234.5');
    expect(fmt(NaN)).toBe('?');
  });
  it('qty keeps exchange precision, never negative', () => {
    expect(qty(-0.002)).toBe('0.002');
    expect(qty(0.12345)).toBe('0.12345');
  });
  it('pnl is signed with ASCII minus (never U+2212)', () => {
    expect(pnl(-0.38)).toBe('-0.38');
    expect(pnl(1.2)).toBe('+1.20');
    expect(pnl(-1234.56)).toBe('-1,235');
    expect(pnl(0)).toBe('0.00');
  });
  it('mmss', () => {
    expect(mmss(47)).toBe('0:47');
    expect(mmss(60)).toBe('1:00');
    expect(mmss(-3)).toBe('0:00');
  });
  it('bar drains from full to empty with the firmware glyphs', () => {
    expect(bar(1)).toBe('━'.repeat(20));
    expect(bar(0)).toBe('─'.repeat(20));
    expect(bar(0.5)).toBe('━'.repeat(10) + '─'.repeat(10));
    expect(bar(0.01)).toBe('━' + '─'.repeat(19)); // a sliver of time left still shows
    expect(bar(NaN)).toBe('─'.repeat(20));
  });
});

describe('screens', () => {
  it('unpaired → pair card; paired without state → connecting', () => {
    expect(view(base({ paired: false })).id).toBe('pair');
    expect(view(base()).id).toBe('connecting');
    contract(view(base({ paired: false })));
  });

  it('POSITION at longest content drops entry when line 2 would overflow', () => {
    const l = view(base({ state: st() }));
    expect(l.id).toBe('position');
    expect(l.l1).toBe('BTCUSDT LONG 0.12345');
    expect(l.l2).toBe('entry 109,876.5 | mark 109,912.3 | uPnL -1,235'); // 46 chars: fits the measured budget
    const huge = view(base({ state: st({ position: { amt: 1.5, entry: 12_345_678.9, mark: 12_345_678.9, uPnl: -123_456.7 } }) }));
    expect(huge.l2).toBe('mark 12,345,678.9 | uPnL -123,457'); // over budget → entry dropped first (design rule)
    expect(l.l3).toBe('hold to arm | line 109,500.1 (1m DEMO)');
    contract(l);
    const short = view(base({ state: st({ position: { amt: 0.002, entry: 59_000, mark: 59_100, uPnl: 0.2 }, prefs: { interval: '1h' } }) }));
    expect(short.l2).toBe('entry 59,000 | mark 59,100 | uPnL +0.20');
    expect(short.l3).toBe('hold to arm | line 109,500.1 (1H)');
  });

  it('SHORT position and no position', () => {
    expect(view(base({ state: st({ position: { amt: -0.002, entry: 1, mark: 1, uPnl: 0 } }) })).l1).toBe('BTCUSDT SHORT 0.002');
    const n = view(base({ state: st({ position: { amt: 0 } }) }));
    expect(n.id).toBe('no-position');
    contract(n);
  });

  it('ARMED shows line, label with DEMO badge, disaster stop and safety copy', () => {
    const l = view(base({ state: st({ rule: rule() }) }));
    expect(l).toMatchObject({ id: 'armed', l1: 'Armed | 1m DEMO < 109,999.9', l2: 'disaster stop 104,499.9 on Binance', l3: 'testnet | reduce-only | not advice' });
    contract(l);
    expect(view(base({ state: st({ rule: rule({ side: 'SHORT', label: '1H' }) }) })).l1).toBe('Armed | 1H > 109,999.9');
  });

  it('COUNTDOWN wrong side (long, BELOW) → exits at close; right side → holding', () => {
    const s = st({ rule: rule() });
    const w = view(base({ state: s, frame: cd(7) }));
    expect(w).toMatchObject({ id: 'countdown', l1: '1m DEMO closes 0:07', l2: '109,888.8 BELOW 109,999.9 | exits at close' });
    const big = view(base({ state: st({ rule: rule({ line: 123_456_789.1 }) }), frame: cd(7, { price: 123_456_700.1 }) }));
    expect(big.l2).toBe('123,456,700.1 BELOW 123,456,789.1 | exits'); // over budget → shorter words, numbers never rounded
    expect(view(base({ state: st({ rule: rule({ line: 59_800 }) }), frame: cd(7, { price: 59_640 }) })).l2).toBe('59,640 BELOW 59,800 | exits at close');
    expect(w.l3.endsWith('  tap = skip')).toBe(true);
    const r = view(base({ state: s, frame: cd(15, { price: 110_000.1, relation: 'ABOVE' }) }));
    expect(r.l2).toBe('110,000.1 ABOVE 109,999.9 | holding');
    const short = view(base({ state: st({ rule: rule({ side: 'SHORT' }) }), frame: cd(15, { price: 110_000.1, relation: 'ABOVE' }) }));
    expect(short.l2).toBe('110,000.1 ABOVE 109,999.9 | exits at close');
    const at = view(base({ state: s, frame: cd(3, { price: 109_999.9, relation: 'AT' }) }));
    expect(at.l2).toContain('| holding'); // equal is no breach
  });

  it('COUNTDOWN line 2 fits the measured budget at the longest wrong-side content', () => {
    const l = view(base({ state: st({ rule: rule() }), frame: cd(7) }));
    // "109,888.8 BELOW 109,999.9 | exits at close" is 42 chars — inside the measured 48.
    contract(l);
  });

  it('stale price never shows BELOW/ABOVE', () => {
    const l = view(base({ state: st({ rule: rule() }), frame: cd(9, { relation: null, priceStale: true }) }));
    expect(l.l2).toBe('price stale | line 109,999.9');
    expect(l.l2).not.toMatch(/BELOW|ABOVE/);
  });

  it('veto accepted for this bar → skipped (server-authoritative, from rule.vetoes)', () => {
    const f = cd(5);
    const l = view(base({ state: st({ rule: rule({ vetoes: [{ barOpenTime: f.phase.barOpenTime, at: T, source: 'glasses' }] }) }), frame: f }));
    expect(l.id).toBe('countdown-skipped');
    expect(l.l3.endsWith('  skipped')).toBe(true);
    expect(l.l2).toBe('109,888.8 BELOW 109,999.9 | skipped');
    contract(l);
    // A veto for another bar does not mark this one.
    const other = view(base({ state: st({ rule: rule({ vetoes: [{ barOpenTime: 1, at: T, source: 'glasses' }] }) }), frame: f }));
    expect(other.id).toBe('countdown');
  });

  it('GRACE: clock at 0:00, empty bar, veto still offered', () => {
    const l = view(base({ state: st({ rule: rule() }), frame: { phase: { kind: 'grace', barOpenTime: T - 60_000, boundary: T, msLeft: 0 }, price: 1, relation: 'BELOW', activity: { kind: 'idle' } } }));
    expect(l).toMatchObject({ id: 'grace', l1: '1m DEMO closes 0:00' });
    expect(l.l3).toBe('─'.repeat(20) + '  tap = skip');
  });

  it('READING then CLOSING; a late click shows too late over CLOSING for 2 s', () => {
    const s = st({ rule: rule() });
    expect(view(base({ state: s, frame: { phase: { kind: 'reading', barOpenTime: 0, boundary: 0 }, activity: { kind: 'idle' } } })).id).toBe('reading');
    const closing = { phase: { kind: 'reading' }, activity: { kind: 'closing', barOpenTime: 0, close: 109_888.8, since: T } };
    const c = view(base({ state: s, frame: closing }));
    expect(c).toMatchObject({ id: 'closing', l1: 'Closing | 1m DEMO closed 109,888.8', l2: 'below 109,999.9 | sending reduce-only', l3: 'testnet' });
    contract(c);
    const late = view(base({ state: s, frame: closing, tooLateUntil: T + 2000 }));
    expect(late.l1).toBe('too late | closing');
    expect(view(base({ state: s, frame: closing, tooLateUntil: T, now: T + 1 })).id).toBe('closing');
    // a tap after the grace, while the close is still being read, says too late too (not silence)
    const readingLate = view(base({ state: s, frame: { phase: { kind: 'reading', barOpenTime: 0, boundary: 0 }, activity: { kind: 'idle' } }, tooLateUntil: T + 2000 }));
    expect(readingLate).toMatchObject({ id: 'too-late', l1: 'too late | reading close', l2: '1m DEMO closed | skip window over' });
    contract(readingLate);
  });

  it('CLOSING takes priority over a countdown phase', () => {
    expect(view(base({ state: st({ rule: rule() }), frame: cd(1, { activity: { kind: 'closing', close: 1 } }) })).id).toBe('closing');
  });

  it('results: closed / vetoed / held / not-closed / dust / stop / missed — all inside the budget', () => {
    const cases: [any, any, string, string][] = [
      [ev('closed', { qty: 0.12345, avgPrice: 109_876.5, close: 109_888.8, line: 109_999.9, stopCancelled: true }), null, 'closed', 'Closed 0.12345 BTC @ 109,876.5'],
      [ev('vetoed', { close: 1, line: 2, breach: true }), rule(), 'vetoed', 'Vetoed | stop still on exchange'],
      [ev('held', { close: 3, line: 2 }), rule(), 'held', 'Bar closed above | holding'],
      [ev('not-closed', { code: -2019, stopPrice: 104_499.9 }), rule(), 'not-closed', 'NOT closed | stop on Binance'],
      [ev('closed-by-disaster-stop'), null, 'closed-by-stop', 'Closed by disaster stop'],
      [ev('dust', { remaining: 0.00049 }), null, 'dust', 'Dust left | stop on Binance'],
      [ev('missed', { stopPrice: 104_499.9 }), rule(), 'missed', 'No close data | stop on Binance'],
      [ev('missed', { stopPrice: 104_499.9, late: true }), rule(), 'missed', 'Too late to act | stop on Binance'],
      [ev('arm-refused', { reason: 'stop-refused', code: -4120 }), null, 'not-armed', 'NOT armed | stop refused'],
      [ev('arm-refused', { reason: 'stop-unknown', code: null }), null, 'not-armed', 'NOT armed | stop status unknown'],
      [ev('arm-refused', { reason: 'hedge-mode' }), null, 'hedge', 'Hedge mode | switch to one-way'],
      [ev('hedge-mode', {}), null, 'hedge', 'Hedge mode | switch to one-way'],
      [ev('closed-elsewhere', { stopCancelled: true }), null, 'closed-elsewhere', 'Position closed elsewhere'],
      [ev('flipped', { stopCancelled: false }), null, 'flipped', 'Position flipped | disarmed'],
      [ev('disarmed'), null, 'disarmed', 'Disarmed | no stop on exchange'],
      [ev('resume-stale'), rule(), 'resume-stale', 'Close not confirmed'],
      [ev('stop-missing', { code: -2013 }), null, 'stop-missing', 'Stop missing on Binance'],
    ];
    for (const [e, r, id, l1] of cases) {
      const l = view(base({ state: st({ rule: r, lastEvent: e }) }));
      expect(l.id, e.kind).toBe(id);
      expect(l.l1).toBe(l1);
      contract(l);
    }
    const closed = view(base({ state: st({ lastEvent: cases[0][0] }) }));
    expect(closed.l2).toBe('1m DEMO closed 109,888.8 < 109,999.9');
    expect(closed.l3).toBe('testnet | stop cancelled | dbl-tap = back');
    expect(view(base({ state: st({ lastEvent: ev('not-closed', { code: -2019, stopPrice: 104_499.9 }), rule: rule() }) })).l3).toBe('open the exchange | code -2019');
    expect(view(base({ state: st({ lastEvent: ev('vetoed', {}), rule: rule() }) })).l2).toBe('still armed for next 1m DEMO close');
  });

  it('a double-tapped result gives way to the resting card; a newer result shows again', () => {
    const s = st({ rule: rule(), lastEvent: ev('vetoed', {}, T - 5) });
    expect(view(base({ state: s, dismissedAt: T - 5 })).id).toBe('armed');
    expect(view(base({ state: { ...s, lastEvent: ev('held', {}, T) }, dismissedAt: T - 5 })).id).toBe('held');
  });

  it('a countdown supersedes the previous bar\'s result', () => {
    expect(view(base({ state: st({ rule: rule(), lastEvent: ev('vetoed') }), frame: cd(12) })).id).toBe('countdown');
  });

  it('non-result events (armed, veto, closing log lines) never stick on the glasses', () => {
    expect(view(base({ state: st({ rule: rule(), lastEvent: ev('veto') }) })).id).toBe('armed');
    expect(view(base({ state: st({ rule: rule(), lastEvent: ev('armed') }) })).id).toBe('armed');
  });

  it('reconnect: While away (closed) or Still armed, until dismissed', () => {
    const away = { kind: 'while-away' as const, at: T, until: T + 20_000 };
    const w = view(base({ away, state: st({ lastEvent: ev('closed', { qty: 0.002, avgPrice: 91_234.5 }) }) }));
    expect(w).toMatchObject({ id: 'while-away', l1: 'While away | closed 0.002 BTC', l2: 'fill 91,234.5' });
    contract(w);
    const sa = view(base({ away: { kind: 'still-armed', at: T, until: T + 20_000 }, state: st({ rule: rule({ label: '1H' }) }) }));
    expect(sa.l1).toBe('Still armed | 1H < 109,999.9');
    contract(sa);
    expect(view(base({ away, dismissedAt: T, state: st({ rule: rule() }) })).id).toBe('armed');
  });

  it('a reconnect mid-window renders the countdown straight from the state snapshot (no frame yet)', () => {
    const f = cd(11);
    const l = view(base({ state: st({ rule: rule(), frame: f }), frame: null }));
    expect(l.l1).toBe('1m DEMO closes 0:11');
  });
});

describe('menu-gesture guard', () => {
  it('cancels a landed or still-pending veto within the window; never one that never reached the server', () => {
    expect(guardShouldCancel(null, T)).toBe(false);
    expect(guardShouldCancel({ at: T }, T + VETO_GUARD_MS)).toBe(true); // pending (WS is ordered: the cancel follows it)
    expect(guardShouldCancel({ at: T, landed: true }, T + 100)).toBe(true);
    expect(guardShouldCancel({ at: T, landed: true }, T + VETO_GUARD_MS)).toBe(true);
    expect(guardShouldCancel({ at: T, failed: true }, T + 100)).toBe(false);
    expect(guardShouldCancel({ at: T, landed: true }, T + VETO_GUARD_MS + 1)).toBe(false);
  });
  it('a repeat tap answered already-vetoed still counts as landed (the first veto is on the server)', () => {
    expect(vetoLanded({ ok: false, reason: 'already-vetoed' })).toBe(true);
    expect(vetoLanded({ ok: true })).toBe(true);
    expect(vetoLanded({ ok: false, reason: 'too-late' })).toBe(false);
    expect(vetoLanded(null)).toBe(false);
  });
  it('a tap that did not land says so; a landed / already-skipped / too-late tap stays quiet (the screen says it)', () => {
    expect(vetoNotice(null)).toBe('skip not sent | no server');
    expect(vetoNotice({ ok: false, reason: 'bad-bar' })).toBe('skip refused | bad-bar');
    expect(vetoNotice({ ok: false, reason: 'already-decided' })).toBe('skip refused | already-decided');
    for (const r of [{ ok: true }, { ok: false, reason: 'already-vetoed' }, { ok: false, reason: 'too-late' }]) expect(vetoNotice(r)).toBeNull();
  });
  it('a tap on the Armed card is never silent: it says when the skip window opens', () => {
    expect(vetoNotice({ ok: false, reason: 'not-in-window' }, { kind: 'armed', msToWindow: 754_000 })).toBe('skip opens in 12m 34s');
    expect(vetoNotice({ ok: false, reason: 'not-in-window' }, { kind: 'armed', msToWindow: 8_200 })).toBe('skip opens in 9s');
    expect(vetoNotice({ ok: false, reason: 'not-in-window' }, null)).toBe('skip opens in the countdown');
    // worst case fits the line-3 budget: 1h rule armed right after a close
    expect(vetoNotice({ ok: false, reason: 'not-in-window' }, { kind: 'armed', msToWindow: 3_539_999 })!.length).toBeLessThanOrEqual(L23_MAX);
    expect(fmtWait(60_000)).toBe('1m 00s');
    expect(fmtWait(1)).toBe('1s');
  });
});

describe('result persistence (QA r1)', () => {
  const closed = ev('closed', { qty: 0.002, avgPrice: 59_145.5, close: 59_157.3, line: 59_307.3, stopCancelled: true }, T);
  const audit = ev('audit', {}, T + 65_000);
  it('a later audit / log line never hides the Closed card', () => {
    const s = st({ position: { amt: 0 }, log: [ev('armed', {}, T - 60_000), closed, audit], lastEvent: audit });
    expect(lastResult(s)?.kind).toBe('closed');
    expect(view(base({ state: s })).id).toBe('closed');
  });
  it('NOT closed stays on screen while the rule is still armed, through later log lines', () => {
    const nc = ev('not-closed', { code: -2019, stopPrice: 58_400 }, T);
    const s = st({ rule: rule(), log: [nc, ev('stop-replaced', {}, T + 5_000), ev('audit', {}, T + 65_000)], lastEvent: ev('audit', {}, T + 65_000) });
    expect(view(base({ state: s })).id).toBe('not-closed');
  });
  it('a new arm supersedes the previous result', () => {
    const s = st({ rule: rule(), log: [ev('disarmed', {}, T), ev('armed', {}, T + 1)] });
    expect(lastResult(s)).toBeNull();
    expect(view(base({ state: s })).id).toBe('armed');
  });
  it('double-tap dismisses the result (server clock), then a resting double-tap exits', () => {
    const s = st({ position: { amt: 0 }, log: [closed, audit] });
    const a = doubleTapAction({ state: s, away: null, dismissedAt: 0, now: T }, 'closed');
    expect(a).toEqual({ kind: 'dismiss-result', dismissedAt: T });
    expect(view(base({ state: s, dismissedAt: T })).id).toBe('no-position');
    expect(doubleTapAction({ state: s, away: null, dismissedAt: T, now: T }, 'no-position').kind).toBe('exit');
  });
  it('double-tap during a live countdown / close is the system exit, never a hidden dismiss', () => {
    const s = st({ rule: rule(), log: [ev('vetoed', {}, T)] });
    for (const id of ['countdown', 'grace', 'closing', 'offline'] as const) expect(doubleTapAction({ state: s, away: null, dismissedAt: 0, now: T }, id).kind).toBe('exit');
  });
});

describe('reconnect card (QA r1)', () => {
  it('a failure while away gets no reconnect card — its own card shows', () => {
    const nc = ev('not-closed', { code: -2019, stopPrice: 58_400 }, T);
    const s = st({ rule: rule(), serverNow: T + 30_000, log: [nc] });
    expect(awayOnReconnect(s, T - 10_000, 0)).toBeNull();
    expect(view(base({ state: s })).id).toBe('not-closed');
  });
  it('a stale "Still armed" card never sits over a failure card', () => {
    const nc = ev('missed', { stopPrice: 58_400 }, T + 1);
    const v = view(base({ away: { kind: 'still-armed', at: T, until: T + 20_000 }, state: st({ rule: rule(), log: [nc] }) }));
    expect(v.id).toBe('missed');
  });
  it('closed while away → While away; armed and away > 10 s → Still armed; expires after its lifetime', () => {
    const closed = ev('closed', { qty: 0.002, avgPrice: 59_145.5 }, T);
    expect(awayOnReconnect(st({ serverNow: T + 5_000, log: [closed] }), T - 1, 100)?.kind).toBe('while-away');
    expect(awayOnReconnect(st({ rule: rule(), serverNow: T + 11_000, log: [] }), T, 100)?.kind).toBe('still-armed');
    expect(awayOnReconnect(st({ rule: rule(), serverNow: T + 5_000, log: [] }), T, 100)).toBeNull();
    expect(awayOnReconnect(st({ rule: rule() }), 0, 100)).toBeNull(); // first ever connect
    const card = { kind: 'still-armed' as const, at: T, until: T + 20_000 };
    expect(view(base({ away: card, state: st({ rule: rule() }), now: T + 20_001 })).id).toBe('armed');
  });
  it('dismissing the card uses the server clock, so a later failure still shows', () => {
    const s = st({ rule: rule(), log: [] });
    const a = doubleTapAction({ state: s, away: { at: T, until: T + 20_000 }, dismissedAt: 0, now: T }, 'still-armed');
    expect(a).toEqual({ kind: 'dismiss-away', dismissedAt: T });
    expect(view(base({ state: st({ rule: rule(), log: [ev('not-closed', {}, T + 10)] }), dismissedAt: T })).id).toBe('not-closed');
  });
});

describe('QA r1 (P1c): copy that cannot mislead', () => {
  it('offline never claims the rule still runs or that the stop still holds; it says where the stop was', () => {
    const v = view(base({ connected: false, state: st({ rule: rule() }) }));
    expect(v.l3).toBe('stop was on Binance | skip unavailable');
    expect(v.l3).not.toMatch(/rule still runs/);
    contract(v);
  });
  it('connecting says what to check after CONNECT_HINT_MS, not before', () => {
    expect(view(base({ startedAt: T - 1000 })).l3).toBe('');
    const late = view(base({ startedAt: T - CONNECT_HINT_MS - 1 }));
    expect(late.l3).toBe('is the server running? | dbl-tap = exit');
    contract(late);
  });
  it('closed over the L1 budget uses @ (never a bare number), and the quiet dead-end cards name the way back (not-closed and missed stay loud alerts, dismissed on purpose)', () => {
    const big = view(base({ state: st({ position: { amt: 0 }, lastEvent: ev('closed', { qty: 0.12345, avgPrice: 109_876.5, close: 1, line: 2, stopCancelled: true }) }) }));
    expect(big.l1).toBe('Closed 0.12345 BTC @ 109,876.5');
    const back = (e: any) => view(base({ state: st({ rule: rule(), lastEvent: e }) })).l3;
    for (const e of [ev('closed-by-disaster-stop'), ev('dust', { remaining: 0.0001 }), ev('stop-missing', { code: -2013 }), ev('arm-refused', { reason: 'hedge-mode' }), ev('arm-refused', { reason: 'stop-refused', code: -4120 }), ev('disarm-failed', { code: -2011 })]) {
      expect(back(e), e.kind).toMatch(/dbl-tap = back/);
    }
    const sm = view(base({ state: st({ rule: rule(), lastEvent: ev('stop-missing', { code: -2013 }) }) }));
    expect(sm.l2).toBe('disarm, then arm again');
    for (const k of ['closed', 'closed-by-disaster-stop', 'dust', 'stop-missing', 'hedge-mode', 'disarm-failed']) contract(view(base({ state: st({ rule: rule(), lastEvent: ev(k, { qty: 0.12345, avgPrice: 109_876.5, close: 1, line: 2, code: -2011, remaining: 0.0001, stopCancelled: true }) }) })));
  });
});

describe('offline (QA r1)', () => {
  it('a dropped socket never leaves a frozen countdown', () => {
    const v = view(base({ connected: false, state: st({ rule: rule() }), frame: cd(21) }));
    expect(v).toMatchObject({ id: 'offline', l1: 'Offline | reconnecting', l2: 'disaster stop 104,499.9 on Binance' });
    contract(v);
  });
  it('connected but silent past STALE_MS during a countdown → offline', () => {
    expect(view(base({ state: st({ rule: rule() }), frame: cd(21), lastMsgAt: T - STALE_MS - 1 })).id).toBe('offline');
    expect(view(base({ state: st({ rule: rule() }), frame: cd(21), lastMsgAt: T - 500 })).id).toBe('countdown');
  });
  it('a notice replaces line 3 for its lifetime only', () => {
    const s = st({ rule: rule() });
    expect(view(base({ state: s, frame: cd(9), notice: { text: 'skip not sent | no server', until: T + 1 } })).l3).toBe('skip not sent | no server');
    expect(view(base({ state: s, frame: cd(9), notice: { text: 'x', until: T } })).l3).toContain('tap = skip');
  });
});

describe('labels (QA r1)', () => {
  it('POSITION carries the 1m DEMO badge; pnl never shows -0.00', () => {
    expect(view(base({ state: st() })).l3).toBe('hold to arm | line 109,500.1 (1m DEMO)');
    expect(pnl(-0.004)).toBe('0.00');
  });
});

describe('QA r2', () => {
  it('an audit / veto line after reconnect never ends the reconnect card; a newer result does', () => {
    const away = { at: T };
    expect(shouldClearAway(away, st({ log: [ev('closed', {}, T - 5), ev('audit', {}, T + 60_000)] }))).toBe(false);
    expect(shouldClearAway(away, st({ log: [ev('held', {}, T + 1)] }))).toBe(true);
    expect(shouldClearAway(null, st({ log: [ev('held', {}, T + 1)] }))).toBe(false);
  });
  it('after a relaunch, results older than the last contact stay dismissed; a newer failure still shows', () => {
    const seen = T;
    const dismissedAt = sessionDismissedAt(seen, T + 50_000);
    expect(view(base({ dismissedAt, state: st({ rule: rule(), log: [ev('vetoed', {}, T - 30_000)] }) })).id).toBe('armed');
    expect(view(base({ dismissedAt, state: st({ rule: rule(), log: [ev('not-closed', {}, T + 10_000)] }) })).id).toBe('not-closed');
    expect(sessionDismissedAt(0, T + 50_000)).toBe(T + 50_000); // first ever session: no history replay
  });
  it('guard window stays inside the server cancel window (500 ms)', () => {
    expect(VETO_GUARD_MS).toBeLessThan(500);
  });
});
