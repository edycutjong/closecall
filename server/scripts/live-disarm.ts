/**
 * Live disarm on Binance Futures TESTNET with the position OPEN: open 0.002 BTC → arm (1H, line below the price) →
 * the stop is listed on the exchange → disarm → the stop is gone from the exchange (confirmed by listing) → flatten.
 * Writes build/evidence/live-disarm-<utc>.json. Proves the cancel-a-live-stop path (the one that removes protection).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BinanceClient, toStep } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';
import { CloseCallService } from '../src/service.js';
import { Store } from '../src/store.js';
import { FakeWatcherless } from './watcherless.js';

const SYMBOL = 'BTCUSDT';
const creds = loadCredentials();
if (!creds) throw new Error('no testnet key');
const bx = new BinanceClient({ creds });
const svc = new CloseCallService({ exchange: bx, store: new Store(':memory:'), watcherFactory: (s, i) => new FakeWatcherless(s, i), pollMs: 1e9 });
const steps: any[] = [];
const step = (name: string, d: Record<string, unknown>) => {
  steps.push({ step: name, at: new Date().toISOString(), ...d });
  console.log(name, JSON.stringify(d));
};

await svc.start();
const f = await bx.symbolFilters(SYMBOL);
if ((await bx.position(SYMBOL)).positionAmt !== 0) throw new Error('flatten first');
const runId = Date.now().toString(36);
const open = await bx.marketOpen(SYMBOL, 'BUY', '0.002', `cc-ld-open-${runId}`);
step('open', { orderId: open.orderId, avgPrice: open.avgPrice });
await svc.poll();
const line = Number(toStep(svc.position!.markPrice * 0.99, f.tickSize));
const armed = await svc.arm({ via: 'phone', line, interval: '1h' });
if (!armed.ok) throw new Error(JSON.stringify(armed));
const stop = armed.rule.stop;
step('armed', { line, stopEndpoint: stop.endpoint, stopId: stop.id, stopPrice: stop.stopPrice, clientId: stop.clientId });
step('stop-listed-before', { live: await bx.stopIsLive(SYMBOL, stop) });
const d = await svc.disarm('phone');
step('disarm', { ...d, glasses: svc.store.state.log.at(-1)?.text });
const liveAfter = await bx.stopIsLive(SYMBOL, stop);
const posMid = await bx.position(SYMBOL);
step('stop-listed-after', { live: liveAfter, positionStillOpen: posMid.positionAmt });
const close = await bx.reduceOnlyClose(SYMBOL, 'SELL', toStep(Math.abs(posMid.positionAmt), f.stepSize), `cc-ld-close-${runId}`);
step('flatten', { orderId: close.orderId, status: close.status, avgPrice: close.avgPrice });
const after = await bx.position(SYMBOL);
svc.stop();
const out = { what: 'Live disarm with the position open: the exchange-held stop is cancelled on its own endpoint and confirmed gone by listing', host: bx.baseUrl, stopEndpoint: stop.endpoint, stopId: stop.id, stopListedBefore: steps.find((s) => s.step === 'stop-listed-before').live, stopListedAfter: liveAfter, positionAfter: after.positionAmt, steps };
mkdirSync(EVIDENCE_DIR, { recursive: true });
const file = join(EVIDENCE_DIR, `live-disarm-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log('wrote', file);
process.exit(out.stopListedBefore && !out.stopListedAfter && after.positionAmt === 0 ? 0 : 1);
