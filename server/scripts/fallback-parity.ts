/**
 * REST-fallback parity (keyless): for N closed 1m bars on the testnet stream, compare the k.x=true close with the closed
 * row of /fapi/v1/klines?limit=2 fetched at boundary + 3 s (exactly what the fallback reads). Shows the fallback decides
 * the same thing as the stream. Writes build/evidence/fallback-parity-<sym>-1m-<n>bars.{csv,json}.
 *
 *   npm run fallback-parity -- 12
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { TESTNET_REST, TESTNET_WS } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SYMBOL = process.env.CC_SYMBOL ?? 'BTCUSDT';
const N = Number(process.argv[2] ?? 12);
const rows: Array<{ openTimeUtc: string; openTime: number; kxClose: string; kxLatencyMs: number; restClose: string | null; equal: boolean }> = [];

const ws = new WebSocket(`${TESTNET_WS}/ws/${SYMBOL.toLowerCase()}@kline_1m`);
console.log(`watching ${N} closed 1m bars on ${TESTNET_WS} (${SYMBOL})`);
ws.on('message', async (raw) => {
  const k = JSON.parse(String(raw)).k;
  if (!k?.x) return;
  const openTime = Number(k.t);
  const boundary = Number(k.T) + 1;
  const kxLatencyMs = Date.now() - boundary;
  const kxClose = String(k.c);
  const wait = boundary + 3000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const res = await fetch(`${TESTNET_REST}/fapi/v1/klines?symbol=${SYMBOL}&interval=1m&limit=2`);
  const data = (await res.json()) as any[][];
  const row = data.find((r) => Number(r[0]) === openTime);
  const restClose = row ? String(row[4]) : null;
  const rec = { openTimeUtc: new Date(openTime).toISOString(), openTime, kxClose, kxLatencyMs, restClose, equal: restClose !== null && Number(restClose) === Number(kxClose) };
  rows.push(rec);
  console.log(JSON.stringify(rec));
  if (rows.length >= N) finish();
});

function finish() {
  ws.close();
  const equal = rows.filter((r) => r.equal).length;
  const lat = rows.map((r) => r.kxLatencyMs).sort((a, b) => a - b);
  const summary = {
    what: 'k.x close vs /fapi/v1/klines?limit=2 closed row at boundary + 3 s (the REST fallback), Binance Futures TESTNET, 1m',
    symbol: SYMBOL,
    bars: rows.length,
    equal,
    kxLatencyMs: { median: lat[Math.floor(lat.length / 2)], max: lat.at(-1) },
    generatedAt: new Date().toISOString(),
    rows,
  };
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stem = join(EVIDENCE_DIR, `fallback-parity-${SYMBOL.toLowerCase()}-1m-${rows.length}bars`);
  writeFileSync(`${stem}.json`, JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(`${stem}.csv`, 'open_time_utc,kx_close,rest_close,equal,kx_latency_ms\n' + rows.map((r) => `${r.openTimeUtc},${r.kxClose},${r.restClose},${r.equal},${r.kxLatencyMs}`).join('\n') + '\n');
  console.log(`\n${equal}/${rows.length} equal → ${stem}.{json,csv}`);
  process.exit(equal === rows.length ? 0 : 1);
}
setTimeout(() => {
  console.error('timeout');
  if (rows.length) finish();
  else process.exit(1);
}, (N + 3) * 60_000);
