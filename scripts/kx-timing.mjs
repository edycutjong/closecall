// Kill test 2 (keyless): how late does the "bar closed" event (k.x = true) arrive after the bar boundary?
// Subscribes to <sym>@kline_<interval> on the Futures Testnet stream (and mainnet for comparison),
// records local receive time minus (k.T + 1 ms) for each closed bar. Local clock is checked against
// the exchange's /fapi/v1/time so the lateness number is not just clock skew.
// Usage: node scripts/kx-timing.mjs [SYMBOL=BTCUSDT] [BARS=3] [INTERVAL=1m] [VENUES=testnet,mainnet]
import { writeFileSync, mkdirSync } from 'node:fs';

const [symbol = 'BTCUSDT', barsArg = '3', interval = '1m', venueArg = 'testnet,mainnet'] = process.argv.slice(2);
const BARS = Number(barsArg);
const LIMIT_MS = 2000;
const allVenues = {
  testnet: { ws: `wss://stream.binancefuture.com/ws/${symbol.toLowerCase()}@kline_${interval}`, rest: 'https://testnet.binancefuture.com' },
  mainnet: { ws: `wss://fstream.binance.com/ws/${symbol.toLowerCase()}@kline_${interval}`, rest: 'https://fapi.binance.com' },
};
const venues = Object.fromEntries(venueArg.split(',').map((n) => [n, allVenues[n]]));

async function clockOffset(rest) {
  // offset = serverTime - localMidpoint (positive: local clock is behind)
  const t0 = Date.now();
  const { serverTime } = await (await fetch(`${rest}/fapi/v1/time`)).json();
  const t1 = Date.now();
  return { offsetMs: serverTime - (t0 + t1) / 2, rttMs: t1 - t0 };
}

function watch(name, { ws: url }) {
  return new Promise((resolve) => {
    const closes = [];
    let msgs = 0;
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { ws.close(); resolve({ name, url, msgs, closes, timedOut: true }); }, (BARS + 1.5) * 60_000);
    ws.onmessage = (ev) => {
      const recv = Date.now();
      msgs++;
      const { k, E } = JSON.parse(ev.data);
      if (!k?.x) return;
      closes.push({ barOpenUtc: new Date(k.t).toISOString(), close: +k.c, boundaryMs: k.T + 1, eventTimeMs: E, recvMs: recv, latenessMs: recv - (k.T + 1), exchangeLagMs: E - (k.T + 1) });
      if (closes.length >= BARS) { clearTimeout(timer); ws.close(); resolve({ name, url, msgs, closes, timedOut: false }); }
    };
    ws.onerror = (e) => { clearTimeout(timer); resolve({ name, url, msgs, closes, error: String(e.message ?? e.type) }); };
  });
}

const clocks = Object.fromEntries(await Promise.all(Object.entries(venues).map(async ([n, v]) => [n, await clockOffset(v.rest)])));
const results = await Promise.all(Object.entries(venues).map(([n, v]) => watch(n, v)));
for (const r of results) {
  const off = clocks[r.name].offsetMs;
  for (const c of r.closes) c.latenessCorrectedMs = Math.round(c.latenessMs + off);
  const xs = r.closes.map((c) => c.latenessCorrectedMs);
  r.maxLatenessCorrectedMs = xs.length ? Math.max(...xs) : null;
  r.pass = xs.length >= BARS && r.maxLatenessCorrectedMs <= LIMIT_MS;
}
const summary = { test: 'kx-timing', symbol, interval, bars: BARS, limitMs: LIMIT_MS, ranAtUtc: new Date().toISOString(), clocks, results,
  pass: results.find((r) => r.name === 'testnet')?.pass ?? false };
mkdirSync('evidence', { recursive: true });
writeFileSync(`evidence/kx-timing-${symbol.toLowerCase()}-${interval}-${BARS}bars-${venueArg.replace(',', '+')}.json`, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({ pass: summary.pass, clocks, results: results.map((r) => ({ name: r.name, msgs: r.msgs, lateness: r.closes.map((c) => c.latenessCorrectedMs), exchangeLag: r.closes.map((c) => c.exchangeLagMs), max: r.maxLatenessCorrectedMs, error: r.error, timedOut: r.timedOut })) }, null, 2));
process.exit(summary.pass ? 0 : 1);
