import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArmedRule } from './actions.js';
import type { Interval } from './engine.js';

export interface LogEvent {
  at: number;
  kind: string;
  /** Glasses-safe one-liner (ASCII + " | "). */
  text: string;
  data?: Record<string, unknown>;
}

export interface Prefs {
  symbol: string;
  interval: Interval;
  disasterPct: number;
  /** Last line the user set, per `${symbol}:${side}` — the smart default a long press arms. */
  lines: Record<string, number>;
}

export interface PersistedState {
  version: 1;
  rule: ArmedRule | null;
  prefs: Prefs;
  log: LogEvent[];
  /** sha256 hex of bearer tokens; raw tokens are never stored. */
  tokenHashes: string[];
  /** Set before a close order leaves, cleared after its outcome: a crash in between is resumed on start. */
  pendingFire: { ruleId: string; barOpenTime: number; clientOrderId: string; close: number; source: 'ws' | 'rest'; at?: number } | null;
  /** Stops the exchange may still hold with no rule behind them; retried every poll until confirmed gone. */
  orphanStops: Array<{ symbol: string; stop: { endpoint: 'order' | 'algoOrder'; clientId: string; stopPrice: number }; reason: string; keepWhileOpen: boolean; since: number }>;
}

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_PATH = process.env.CC_STATE_FILE ?? resolve(here, '..', '.data', 'state.json');

export function defaultState(): PersistedState {
  return { version: 1, rule: null, prefs: { symbol: 'BTCUSDT', interval: '1h', disasterPct: 1.5, lines: {} }, log: [], tokenHashes: [], pendingFire: null, orphanStops: [] };
}

/**
 * state.json persistence so a restart neither double-fires (rule.decided survives) nor forgets an armed rule.
 * Writes are atomic (tmp + rename) and synchronous: the decision is persisted BEFORE any order is sent.
 */
export class Store {
  state: PersistedState;
  constructor(readonly path: string = DEFAULT_STATE_PATH) {
    this.state = defaultState();
    if (path !== ':memory:' && existsSync(path)) {
      try {
        const loaded = JSON.parse(readFileSync(path, 'utf8')) as PersistedState;
        if (loaded.version === 1) this.state = { ...defaultState(), ...loaded, prefs: { ...defaultState().prefs, ...loaded.prefs } };
      } catch {
        /* corrupt file → start clean; the exchange still holds the disaster stop */
      }
    }
  }

  save(): void {
    if (this.path === ':memory:') return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }

  log(kind: string, text: string, data?: Record<string, unknown>, at = Date.now()): LogEvent {
    const e: LogEvent = { at, kind, text, ...(data ? { data } : {}) };
    this.state.log.push(e);
    if (this.state.log.length > 200) this.state.log.splice(0, this.state.log.length - 200);
    this.save();
    return e;
  }
}
