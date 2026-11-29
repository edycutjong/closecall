// Wedge evidence (keyless): how often does a plain price stop fire on a wick that the bar then closes back over?
// Replays the preset line `Last 1H low` (= the previous closed 1h bar's low) over N closed Binance USDM Futures TESTNET 1h bars.
//   plain stop  fires on bar t  when low(t)  <  line      (any trade through the line)
//   Close Call  fires on bar t  when close(t) <  line      (the bar CLOSED through the line)
//   wick-only   = plain fires, Close Call does not (the bar closed back at/above the line)
// Descriptive replay of an arbitrary-but-named line, NOT a P&L claim and NOT a stop-out rate: the line re-arms every bar (a real
// rule holds one fixed line and ends the position once it fires), and bars are counted independently. Testnet BTCUSDT is thinner than
// mainnet, so wick frequency here is likely HIGHER than on mainnet. Price basis: raw bar low / close (a live stop may trigger on mark price).
// Usage: node scripts/wedge-replay.mjs [SYMBOL=BTCUSDT] [N=500] [INTERVAL=1h]
import { writeFileSync, mkdirSync } from 'node:fs';
const [symbol = 'BTCUSDT', nArg = '500', interval = '1h'] = process.argv.slice(2);
const N = Number(nArg);
const base = 'https://testnet.binancefuture.com';
const res = await fetch(`${base}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${Math.min(N + 2, 1500)}`);
if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
const now = Date.now();
const bars = (await res.json()).filter((r) => r[6] < now).map((r) => ({ t: r[0], high: +r[2], low: +r[3], close: +r[4] }));
let plain = 0, closeCall = 0, wickOnly = 0, worstDepthPct = 0;
const rows = [];
for (let i = 1; i < bars.length; i++) {
  const line = bars[i - 1].low;
  const p = bars[i].low < line, c = bars[i].close < line;
  if (p) plain++; if (c) closeCall++;
  if (p && !c) { wickOnly++; worstDepthPct = Math.max(worstDepthPct, ((line - bars[i].low) / line) * 100); }
  rows.push({ openTimeUtc: new Date(bars[i].t).toISOString(), line, low: bars[i].low, close: bars[i].close, plainFires: p, closeCallFires: c });
}
const n = bars.length - 1;
const summary = {
  test: 'wedge-replay', symbol, interval, source: base, bars: n, ranAtUtc: new Date().toISOString(),
  line: 'previous closed bar low (preset "Last 1H low")', plainStopFires: plain, closeCallFires: closeCall,
  wickOnlyBreaches: wickOnly, wickOnlyShareOfPlainFiresPct: plain ? +((wickOnly / plain) * 100).toFixed(1) : null,
  deepestWickOnlyBreachPct: +worstDepthPct.toFixed(3),
  caveat: 'Descriptive replay, not a stop-out rate and not P&L: the line re-arms every bar (a real rule holds one fixed line and ends the position once it fires) and bars are counted independently. Testnet candles: wick frequency is likely higher than on mainnet. Price basis is the raw bar low/close, not mark price.',
};
mkdirSync(new URL('../evidence/', import.meta.url), { recursive: true });
const out = new URL(`../evidence/wedge-replay-${symbol.toLowerCase()}-${interval}-${n}bars.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ ...summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
