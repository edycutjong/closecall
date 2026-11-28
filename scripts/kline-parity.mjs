// Kill test 1 (keyless): are Binance USDⓈ-M Futures *Testnet* 1h candles close enough to mainnet
// that a close-rule demo on testnet reads as real? Pulls the last N closed 1h klines from both,
// joins on openTime, writes a CSV + JSON summary to evidence/.
// Usage: node scripts/kline-parity.mjs [SYMBOL=BTCUSDT] [N=48] [INTERVAL=1h]
import { writeFileSync, mkdirSync } from 'node:fs';

const [symbol = 'BTCUSDT', nArg = '48', interval = '1h'] = process.argv.slice(2);
const N = Number(nArg);
const TESTNET = 'https://testnet.binancefuture.com';
const MAINNET = 'https://fapi.binance.com';

async function klines(base) {
  // limit N+1: the newest row is the still-open bar, dropped below.
  const url = `${base}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${N + 1}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${await res.text()}`);
  const rows = await res.json();
  const now = Date.now();
  return rows.filter((r) => r[6] < now).slice(-N).map((r) => ({
    openTime: r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], closeTime: r[6],
  }));
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const [tn, mn] = await Promise.all([klines(TESTNET), klines(MAINNET)]);
const byOpen = new Map(mn.map((k) => [k.openTime, k]));
const rows = [];
for (const t of tn) {
  const m = byOpen.get(t.openTime);
  if (!m) continue;
  const gapPct = (Math.abs(t.close - m.close) / m.close) * 100;
  const lowGapPct = (Math.abs(t.low - m.low) / m.low) * 100;
  rows.push({ openTimeUtc: new Date(t.openTime).toISOString(), testnetClose: t.close, mainnetClose: m.close, closeGapPct: gapPct, testnetLow: t.low, mainnetLow: m.low, lowGapPct });
}
const gaps = rows.map((r) => r.closeGapPct);
const lowGaps = rows.map((r) => r.lowGapPct);
const summary = {
  test: 'kline-parity', symbol, interval, requested: N, joined: rows.length,
  ranAtUtc: new Date().toISOString(),
  medianCloseGapPct: +median(gaps).toFixed(5), maxCloseGapPct: +Math.max(...gaps).toFixed(5),
  medianLowGapPct: +median(lowGaps).toFixed(5), maxLowGapPct: +Math.max(...lowGaps).toFixed(5),
  thresholdPct: 0.1,
};
summary.pass = rows.length >= N * 0.9 && summary.medianCloseGapPct <= summary.thresholdPct;
mkdirSync('evidence', { recursive: true });
const tag = `${symbol.toLowerCase()}-${interval}`;
writeFileSync(`evidence/kline-parity-${tag}.csv`,
  'open_time_utc,testnet_close,mainnet_close,close_gap_pct,testnet_low,mainnet_low,low_gap_pct\n' +
  rows.map((r) => [r.openTimeUtc, r.testnetClose, r.mainnetClose, r.closeGapPct.toFixed(5), r.testnetLow, r.mainnetLow, r.lowGapPct.toFixed(5)].join(',')).join('\n') + '\n');
writeFileSync(`evidence/kline-parity-${tag}.json`, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.pass ? 0 : 1);
