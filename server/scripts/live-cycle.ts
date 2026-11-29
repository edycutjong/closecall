/**
 * Live engine cycle on Binance Futures TESTNET, 1m DEMO mode, through the real CloseCallService (engine + kline stream
 * + order client + failure path). No mocks.
 *
 *   npm run live-cycle -- veto-then-close   # bar 1: veto in the final window (scripted, source "phone") → Vetoed;
 *                                           # bar 2: no veto → reduce-only close at the bar close
 *   npm run live-cycle -- force-rest        # kline WebSocket disabled: the close is decided from the REST row
 *
 * The breach is STAGED: the line is placed above the price (long) so the 1m close lands below it. Testnet 1m price
 * barely moves; this is labelled wherever the run is quoted. Opens and closes 0.002 BTC of testnet margin.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BinanceClient, toStep } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';
import { KlineWatcher } from '../src/klines.js';
import { CloseCallService } from '../src/service.js';
import { Store, type LogEvent } from '../src/store.js';

const MODE = process.argv[2] ?? 'veto-then-close';
const SYMBOL = 'BTCUSDT';
const QTY = '0.002';
const STAGE_ABOVE = Number(process.env.CC_STAGE_ABOVE ?? 150); // USDT above the mark

const creds = loadCredentials();
if (!creds) throw new Error('no testnet key in ~/.config/binance/testnet.env');
const bx = new BinanceClient({ creds });
const store = new Store(':memory:');
store.state.prefs.interval = '1m';
const forceRest = MODE === 'force-rest';
const svc = new CloseCallService({
  exchange: bx,
  store,
  fireEvidence: true,
  pollMs: 15_000,
  watcherFactory: (symbol, interval, now) => new KlineWatcher({ symbol, interval, now, disableWs: forceRest }),
});
const events: LogEvent[] = [];
const frames: Array<{ at: number; phase: string; secsLeft?: number; price: number | null }> = [];
svc.on('event', (e: LogEvent) => {
  events.push(e);
  console.log(`[${new Date(e.at).toISOString()}] ${e.kind}: ${e.text}`);
});
svc.on('frame', (f: any) => {
  frames.push({ at: f.serverNow, phase: f.phase?.kind ?? 'none', secsLeft: f.phase?.secsLeft, price: f.price });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout waiting');
    await sleep(100);
  }
};

async function main() {
  await svc.start();
  const f = await bx.symbolFilters(SYMBOL);
  const pos0 = await bx.position(SYMBOL);
  if (pos0.positionAmt !== 0) throw new Error(`flatten ${SYMBOL} first (positionAmt ${pos0.positionAmt})`);
  const runId = Date.now().toString(36);
  const open = await bx.marketOpen(SYMBOL, 'BUY', QTY, `cc-lc-open-${runId}`);
  console.log(`opened ${open.executedQty} @ ${open.avgPrice} (orderId ${open.orderId})`);
  await svc.poll();

  // Arm ~3 s after a 1m boundary so the whole bar is observed.
  const now = svc.now();
  const nextArm = Math.ceil(now / 60_000) * 60_000 + 3_000;
  const waitMs = nextArm - now > 60_000 ? nextArm - now - 60_000 : nextArm - now;
  console.log(`arming in ${Math.round(waitMs / 1000)} s`);
  await sleep(waitMs);
  const mark = svc.position!.markPrice || open.avgPrice;
  const line = Number(toStep(mark + STAGE_ABOVE, f.tickSize));
  const armed = await svc.arm({ via: 'phone', line, interval: '1m' });
  if (!armed.ok) throw new Error(`arm refused: ${JSON.stringify(armed)}`);
  console.log(`armed: line ${line} (STAGED: ${STAGE_ABOVE} USDT above mark ${mark}), stop ${armed.rule.stop.stopPrice} via ${armed.rule.stop.endpoint}`);

  let vetoInfo: unknown = null;
  if (MODE === 'veto-then-close') {
    await waitFor(() => (svc.phase()?.kind === 'countdown' && (svc.phase() as any).secsLeft <= 6), 70_000);
    const v = svc.veto('phone');
    vetoInfo = { ...v, note: 'scripted veto through the same service.veto path the glasses click uses; glasses/simulator veto is measured in P1b' };
    console.log('veto:', JSON.stringify(v));
    await waitFor(() => events.some((e) => e.kind === 'vetoed'), 30_000);
  }
  await waitFor(() => events.some((e) => ['closed', 'not-closed', 'closed-by-disaster-stop', 'dust', 'held', 'closed-elsewhere'].includes(e.kind)), 130_000);
  const after = await bx.position(SYMBOL);
  svc.stop();

  const result = events.find((e) => ['closed', 'not-closed', 'closed-by-disaster-stop', 'dust', 'held'].includes(e.kind))!;
  if (after.positionAmt !== 0) {
    // Never leave a test position behind (e.g. the staged breach did not happen).
    await bx.reduceOnlyClose(SYMBOL, 'SELL', toStep(Math.abs(after.positionAmt), f.stepSize), `cc-lc-clean-${runId}`);
    if (svc.rule) await bx.cancelDisasterStop(SYMBOL, svc.rule.stop);
  }
  const summary = {
    what: `Close Call live engine cycle on Binance Futures TESTNET, 1m DEMO, mode=${MODE}; breach STAGED (line ${STAGE_ABOVE} USDT above mark)`,
    host: bx.baseUrl,
    mode: MODE,
    klineSource: forceRest ? 'REST fallback only (WebSocket disabled): last aggTrade before the boundary, two equal reads' : 'WebSocket k.x (REST fallback armed)',
    open: { orderId: open.orderId, avgPrice: open.avgPrice, exchangeTime: open.updateTime },
    rule: { id: armed.rule.id, line, interval: '1m', stopPrice: armed.rule.stop.stopPrice, stopEndpoint: armed.rule.stop.endpoint, stopId: armed.rule.stop.id, stopAttempts: armed.rule.stop.attempts },
    veto: vetoInfo,
    result: result && { kind: result.kind, text: result.text, data: result.data },
    positionAfter: after.positionAmt,
    events,
    countdownFrames: frames.filter((x) => x.phase !== 'armed'),
  };
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = join(EVIDENCE_DIR, `live-cycle-${MODE}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(summary, null, 2) + '\n');
  console.log(`\nwrote ${file}`);
  process.exit(result?.kind === 'closed' ? 0 : 1);
}

main().catch(async (e) => {
  console.error('LIVE CYCLE FAILED', e);
  try {
    const p = await bx.position(SYMBOL);
    if (p.positionAmt !== 0) await bx.reduceOnlyClose(SYMBOL, p.positionAmt > 0 ? 'SELL' : 'BUY', toStep(Math.abs(p.positionAmt), 0.001), `cc-lc-abort-${Date.now().toString(36)}`);
    if (svc.rule) await bx.cancelDisasterStop(SYMBOL, svc.rule.stop);
  } catch {}
  process.exit(1);
});
