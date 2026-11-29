import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
/** build/evidence — every number the README or video quotes must grep to a file under here. */
export const EVIDENCE_DIR = process.env.CC_EVIDENCE_DIR ?? resolve(here, '..', '..', 'evidence');

const SECRET_KEYS = new Set(['signature', 'apikey', 'x-mbx-apikey', 'secret', 'token']);

/** Deep copy without signature / key fields. */
export function redact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redact(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k.toLowerCase())) continue;
      out[k] = redact(v);
    }
    return out as T;
  }
  return value;
}

export type EvidenceSink = (name: string, record: unknown) => void;

let seq = 0;
/** Writes evidence/orders/<utc>-<seq>-<name>.json. Disabled under vitest unless a dir is set explicitly. */
export const writeOrderEvidence: EvidenceSink = (name, record) => {
  if (process.env.VITEST && !process.env.CC_EVIDENCE_DIR) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(EVIDENCE_DIR, 'orders', `${stamp}-${String(++seq).padStart(3, '0')}-${name.replace(/[^a-z0-9_-]/gi, '_')}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(redact(record), null, 2) + '\n');
};
