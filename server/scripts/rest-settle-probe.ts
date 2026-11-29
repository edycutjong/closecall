/**
 * How long after the bar boundary does the testnet REST kline row settle — and is the last aggTrade before the boundary
 * right sooner? For N closed 1m bars: k.x close from the stream, then /fapi/v1/klines (limit=2 and startTime=<open>&limit=1)
 * and /fapi/v1/aggTrades (last trade in [boundary-60s, boundary-1]) at fixed offsets after the boundary; the settled row
 * re-read at +65 s. Keyless. Writes build/evidence/rest-settle-probe-<sym>-1m-<n>bars.json.
 *
 *   npx tsx scripts/rest-settle-probe.ts 6
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { TESTNET_REST, TESTNET_WS } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SYMBOL = 'BTCUSDT';
const N = Number(process.argv[2] ?? 6);
const OFFSETS = [1000, 2000, 3000, 5000, 8000, 13000, 21000, 34000];
const TAG = process.env.CC_TAG ?? '';
const bars: any[] = [];
let pending = 0;

const get = async (q: string) => (await (await fetch(`${TESTNET_REST}/fapi/v1/klines?symbol=${SYMBOL}&interval=1m&${q}`)).json()) as any[][];

const ws = new WebSocket(`${TESTNET_WS}/ws/${SYMBOL.toLowerCase()}@kline_1m`);
ws.on('message', (raw) => {
  const k = JSON.parse(String(raw)).k;
  if (!k?.x || bars.length >= N) return;
  const openTime = Number(k.t);
  const boundary = Number(k.T) + 1;
  const bar: any = { openTimeUtc: new Date(openTime).toISOString(), openTime, kxClose: Number(k.c), kxLatencyMs: Date.now() - boundary, reads: [] as any[] };
  bars.push(bar);
  pending++;
  for (const off of OFFSETS) {
    setTimeout(async () => {
      const [a, b, t] = await Promise.all([
        get('limit=2'),
        get(`startTime=${openTime}&limit=1`),
        fetch(`${TESTNET_REST}/fapi/v1/aggTrades?symbol=${SYMBOL}&startTime=${boundary - 60_000}&endTime=${boundary - 1}&limit=1000`).then((r) => r.json() as Promise<any[]>),
      ]);
      const ra = a.find((r) => Number(r[0]) === openTime);
      const rb = b.find((r) => Number(r[0]) === openTime);
      const lt = Array.isArray(t) && t.length ? Number(t[t.length - 1].p) : null;
      bar.reads.push({ offsetMs: off, limit2Close: ra ? Number(ra[4]) : null, startTimeClose: rb ? Number(rb[4]) : null, lastAggTrade: lt });
    }, Math.max(0, boundary + off - Date.now()));
  }
  setTimeout(async () => {
    const s = (await get(`startTime=${openTime}&limit=1`))[0];
    bar.settledClose = s ? Number(s[4]) : null;
    bar.kxEqualsSettled = bar.settledClose === bar.kxClose;
    bar.aggTradeEqualsSettledAtEveryOffset = bar.reads.every((r: any) => r.lastAggTrade === bar.settledClose);
    bar.firstSettledOffsetMs = bar.reads.sort((x: any, y: any) => x.offsetMs - y.offsetMs).find((r: any) => r.limit2Close === bar.settledClose && r.startTimeClose === bar.settledClose)?.offsetMs ?? null;
    console.log(JSON.stringify({ bar: bar.openTimeUtc, kx: bar.kxClose, settled: bar.settledClose, reads: bar.reads.map((r: any) => `${r.offsetMs / 1000}s:${r.limit2Close}/${r.startTimeClose}/${r.lastAggTrade}`).join(' ') }));
    if (--pending === 0 && bars.length >= N) finish();
  }, Math.max(0, boundary + 65_000 - Date.now()));
  if (bars.length >= N) ws.close();
});

function finish() {
  const out = {
    what: "Testnet 1m BTCUSDT: k.x close vs REST reads at fixed offsets after the boundary. limit2Close = /fapi/v1/klines?limit=2 row; startTimeClose = /fapi/v1/klines?startTime=<open>&limit=1 row; lastAggTrade = price of the last /fapi/v1/aggTrades trade in [boundary-60s, boundary-1]; settledClose = klines row re-read at boundary + 65 s",
    symbol: SYMBOL,
    bars: bars.length,
    kxEqualsSettled: bars.filter((b) => b.kxEqualsSettled).length,
    aggTradeEqualsSettledAtEveryOffset: bars.filter((b) => b.aggTradeEqualsSettledAtEveryOffset).length,
    generatedAt: new Date().toISOString(),
    rows: bars,
  };
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const f = join(EVIDENCE_DIR, `rest-settle-probe-${SYMBOL.toLowerCase()}-1m-${bars.length}bars${TAG}.json`);
  writeFileSync(f, JSON.stringify(out, null, 2) + '\n');
  console.log(`k.x == settled ${out.kxEqualsSettled}/${out.bars} → ${f}`);
  process.exit(0);
}
