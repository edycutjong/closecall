/** Menu-gesture guard window: a menu-open or long press this soon after a veto tap means the tap was the menu's lead-in. */
export const VETO_GUARD_MS = 500;

export function guardShouldCancel(lastVeto: { at: number; ok?: boolean } | null, now: number): boolean {
  if (!lastVeto) return false;
  if (lastVeto.ok === false) return false; // the veto never landed: nothing to take back
  return now - lastVeto.at <= VETO_GUARD_MS;
}
