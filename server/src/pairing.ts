import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const CODE_TTL_MS = 5 * 60_000;
export const MAX_ATTEMPTS_PER_MIN = 5;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Pairing: the server prints a 6-digit code; the phone page in the plugin WebView trades it for a 128-bit bearer token.
 * Single-use, 5-minute TTL, ≤ 5 attempts per minute (all callers combined — a 6-digit code must not be brute-forced).
 */
export class Pairing {
  private code: { value: string; expires: number } | null = null;
  private attempts: number[] = [];

  constructor(
    private readonly tokenHashes: string[],
    private readonly onChange: () => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  /** New code (replaces any previous one). */
  issue(): string {
    const value = String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.code = { value, expires: this.now() + CODE_TTL_MS };
    // A fresh code gets a fresh attempt window: issue() is reachable only at start-up or from the server's own
    // terminal (localhost), so this never lifts the remote brute-force bound — it un-sticks a fumbled pairing.
    this.attempts = [];
    return value;
  }

  currentCode(): { value: string; expires: number } | null {
    if (this.code && this.code.expires <= this.now()) this.code = null;
    return this.code;
  }

  redeem(input: string): { ok: true; token: string } | { ok: false; reason: 'rate-limited' | 'invalid' | 'expired' } {
    const t = this.now();
    this.attempts = this.attempts.filter((a) => t - a < 60_000);
    if (this.attempts.length >= MAX_ATTEMPTS_PER_MIN) return { ok: false, reason: 'rate-limited' };
    this.attempts.push(t);
    const c = this.code;
    if (!c) return { ok: false, reason: 'invalid' };
    if (c.expires <= t) {
      this.code = null;
      return { ok: false, reason: 'expired' };
    }
    const str = String(input ?? '');
    if (!/^\d{6}$/.test(str)) return { ok: false, reason: 'invalid' };
    if (!timingSafeEqual(Buffer.from(str), Buffer.from(c.value))) return { ok: false, reason: 'invalid' };
    this.code = null; // single use
    const token = randomBytes(16).toString('hex'); // 128-bit
    this.tokenHashes.push(hashToken(token));
    if (this.tokenHashes.length > 10) this.tokenHashes.splice(0, this.tokenHashes.length - 10);
    this.onChange();
    return { ok: true, token };
  }

  /** Lost phone / glasses: every lens token stops working at once (localhost terminal only, see api.ts). */
  revokeAll(): number {
    const n = this.tokenHashes.length;
    this.tokenHashes.splice(0, n);
    this.onChange();
    return n;
  }

  verify(token: string | null | undefined): boolean {
    if (!token) return false;
    const h = hashToken(token);
    return this.tokenHashes.includes(h);
  }
}
