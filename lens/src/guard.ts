/**
 * Gesture decisions, kept pure so they are unit-tested (main.ts only wires them to the SDK and the socket).
 */
import { FAILURE_KINDS, lastResult, type ScreenId } from './screens';

/** Menu-gesture guard window: a menu-open or long press this soon after a veto tap means the tap was the menu's lead-in.
 *  350 ms, below the server's 500 ms cancel window (measured from the server's veto time), so BLE jitter can't push a
 *  guard cancel past what the server accepts. */
export const VETO_GUARD_MS = 350;

export type LastVeto = { at: number; bar?: number; landed?: boolean; failed?: boolean };

/** A veto is on the server if it was accepted now or earlier for this bar (a repeat tap answers `already-vetoed`). */
export function vetoLanded(r: any): boolean {
  return !!r && (r.ok === true || r.reason === 'already-vetoed');
}

/** Guard: cancel when the menu / long press follows a veto tap within the window — unless that veto certainly never
 *  reached the server (then there is nothing to take back). A still-pending veto is cancelled too (the WS is ordered). */
export function guardShouldCancel(lastVeto: LastVeto | null, now: number): boolean {
  if (!lastVeto || lastVeto.failed) return false;
  return now - lastVeto.at <= VETO_GUARD_MS;
}

/** 754000 → '12m 34s'; 9000 → '9s'. */
export function fmtWait(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/**
 * What a veto reply should tell the wearer (null = the screen already says it: `skipped`, `too late`, or nothing to
 * skip). A tap on the Armed card is the most common one and must never be silent: say when the skip window opens.
 */
export function vetoNotice(r: any, phase?: { kind?: string; msToWindow?: number } | null): string | null {
  if (!r) return 'skip not sent | no server';
  if (r.reason === 'not-in-window') {
    return phase?.kind === 'armed' && typeof phase.msToWindow === 'number' ? `skip opens in ${fmtWait(phase.msToWindow)}` : 'skip opens in the countdown';
  }
  if (r.ok || r.reason === 'already-vetoed' || r.reason === 'not-armed' || r.reason === 'too-late') return null;
  return `skip refused | ${String(r.reason ?? 'error').slice(0, 24)}`;
}

/** Screens during which a double-tap must not "go back" (the system owns double-tap there: exit dialog). */
const LIVE: ScreenId[] = ['countdown', 'countdown-skipped', 'grace', 'reading', 'closing', 'too-late', 'offline'];

/** Double-tap: dismiss the reconnect card, else dismiss the result card, else the system exit dialog (root page). */
export function doubleTapAction(
  ui: { state: any; away: { at: number; until: number } | null; dismissedAt: number; now: number },
  shown: ScreenId,
): { kind: 'dismiss-away'; dismissedAt: number } | { kind: 'dismiss-result'; dismissedAt: number } | { kind: 'exit' } {
  if (LIVE.includes(shown)) return { kind: 'exit' };
  if (ui.away && ui.away.at > ui.dismissedAt && ui.now < ui.away.until && (shown === 'while-away' || shown === 'still-armed')) {
    return { kind: 'dismiss-away', dismissedAt: Math.max(ui.dismissedAt, ui.away.at) };
  }
  const res = lastResult(ui.state);
  if (res && res.at > ui.dismissedAt) return { kind: 'dismiss-result', dismissedAt: res.at };
  return { kind: 'exit' };
}

/**
 * Reconnect card decision on the first state after a (re)connect. `seen` = server time we last heard from the server.
 * A failure newer than `seen` gets no reconnect card: its own card shows (and is dismissed on its own server time).
 */
export function awayOnReconnect(state: any, seen: number, localNow: number, lifetimeMs = 20_000): { kind: 'while-away' | 'still-armed'; at: number; until: number } | null {
  if (!seen || !state) return null;
  const res = lastResult(state);
  const newer = res && res.at > seen ? res : null;
  if (newer && FAILURE_KINDS.has(newer.kind)) return null;
  if (newer?.kind === 'closed') return { kind: 'while-away', at: state.serverNow, until: localNow + lifetimeMs };
  if (!newer && state.rule && state.serverNow - seen > 10_000) return { kind: 'still-armed', at: state.serverNow, until: localNow + lifetimeMs };
  return null;
}

/** A newer RESULT (not any log line: audits, vetoes, stop re-placements keep coming) ends the reconnect card. */
export function shouldClearAway(away: { at: number } | null, state: any): boolean {
  const r = lastResult(state);
  return !!away && !!r && r.at > away.at;
}

/** First state of a lens session: results older than the last time this lens heard the server were already seen (or
 *  belong to an earlier session) and must not resurface over the live card after a relaunch. */
export function sessionDismissedAt(seen: number, serverNow: number): number {
  return seen > 0 ? seen : serverNow;
}
