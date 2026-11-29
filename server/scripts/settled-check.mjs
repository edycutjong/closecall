// Re-reads the SETTLED testnet klines for every bar in a fallback-parity JSON and records which source matched:
// the k.x close (stream) or the REST row read at boundary + 3 s. Keyless.
//   node scripts/settled-check.mjs ../evidence/fallback-parity-btcusdt-1m-12bars.json
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
const d = JSON.parse(readFileSync(file, 'utf8'));
const first = d.rows[0].openTime;
const url = `https://testnet.binancefuture.com/fapi/v1/klines?symbol=${d.symbol}&interval=1m&startTime=${first}&limit=${d.rows.length}`;
const settled = new Map((await (await fetch(url)).json()).map((r) => [Number(r[0]), Number(r[4])]));
const rows = d.rows.map((r) => {
  const s = settled.get(r.openTime);
  return { openTimeUtc: r.openTimeUtc, kxClose: Number(r.kxClose), restAt3s: Number(r.restClose), settledClose: s, kxMatchesSettled: s === Number(r.kxClose), restAt3sMatchesSettled: s === Number(r.restClose), restAt3sGap: +(Number(r.restClose) - s).toFixed(2) };
});
const out = {
  what: 'Which close is right? k.x (stream) vs REST row at boundary + 3 s, both checked against the settled testnet kline re-read later',
  source: file.split('/').pop(),
  settledReadAt: new Date().toISOString(),
  settledUrl: url,
  bars: rows.length,
  kxMatchesSettled: rows.filter((r) => r.kxMatchesSettled).length,
  restAt3sMatchesSettled: rows.filter((r) => r.restAt3sMatchesSettled).length,
  maxRestAt3sGap: Math.max(...rows.map((r) => Math.abs(r.restAt3sGap))),
  rows,
};
const outFile = file.replace(/\.json$/, '-settled.json');
writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
console.log(`k.x = settled ${out.kxMatchesSettled}/${out.bars}; REST@+3s = settled ${out.restAt3sMatchesSettled}/${out.bars}; max REST gap ${out.maxRestAt3sGap} → ${outFile}`);
