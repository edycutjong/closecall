/**
 * Keyed testnet round trip (P1a acceptance): open 0.002 BTC long → disaster stop (classic, then algo if refused)
 * → reduce-only MARKET close → position reads 0 → cancel the stop on the endpoint that placed it.
 * Every exchange response lands in build/evidence/orders/; the summary in build/evidence/roundtrip-<utc>.json.
 * Binance USD-M Futures TESTNET only (the client refuses any other host).
 *
 *   npm run roundtrip            # BTCUSDT, 0.002, 1.5 % stop distance
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BinanceClient, toStep, errInfo } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SYMBOL = process.env.CC_SYMBOL ?? 'BTCUSDT';
const QTY = process.env.CC_QTY ?? '0.002';
const STOP_PCT = Number(process.env.CC_STOP_PCT ?? 1.5);

const creds = loadCredentials();
if (!creds) {
  console.error('No testnet key: put BINANCE_TESTNET_KEY / BINANCE_TESTNET_SECRET in ~/.config/binance/testnet.env');
  process.exit(2);
}
const bx = new BinanceClient({ creds });
const steps: Array<Record<string, unknown>> = [];
const step = (name: string, data: Record<string, unknown>) => {
  const row = { step: name, localTime: new Date().toISOString(), ...data };
  steps.push(row);
  console.log(JSON.stringify(row));
};

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const r = await fn();
  return [r, Math.round(performance.now() - t0)];
}

async function main() {
  const offset = await bx.syncTime();
  step('time', { host: bx.baseUrl, offsetMs: offset });
  const f = await bx.symbolFilters(SYMBOL);
  step('filters', { ...f });
  const hedge = await bx.isHedgeMode();
  step('positionMode', { dualSidePosition: hedge });
  if (hedge) throw new Error('account is in hedge mode; Close Call is one-way only');

  const before = await bx.position(SYMBOL);
  step('position-before', { ...before });
  if (before.positionAmt !== 0) throw new Error(`refusing: ${SYMBOL} already has a position (${before.positionAmt}); flatten it first`);

  const runId = Date.now().toString(36);
  const [open, openMs] = await timed(() => bx.marketOpen(SYMBOL, 'BUY', QTY, `cc-rt-open-${runId}`));
  step('open', { orderId: open.orderId, status: open.status, executedQty: open.executedQty, avgPrice: open.avgPrice, updateTime: open.updateTime, sendToAcceptMs: openMs });

  const pos = await bx.position(SYMBOL);
  step('position-open', { ...pos });

  const stopPrice = toStep(pos.markPrice * (1 - STOP_PCT / 100), f.tickSize);
  let stop;
  try {
    const [s, ms] = await timed(() => bx.placeDisasterStop(SYMBOL, 'SELL', stopPrice, `cc-rt-ds-${runId}`));
    stop = s;
    step('disaster-stop', { endpoint: s.endpoint, id: s.id, clientId: s.clientId, stopPrice: s.stopPrice, attempts: s.attempts, totalMs: ms });
  } catch (e) {
    step('disaster-stop-failed', { error: errInfo(e), attempts: (e as any).attempts });
    // Never leave a naked test position: close it before failing.
    await bx.reduceOnlyClose(SYMBOL, 'SELL', QTY, `cc-rt-abort-${runId}`);
    throw e;
  }

  if (stop.endpoint === 'algoOrder') {
    const open = await bx.openAlgoOrders(SYMBOL);
    const mine = open.find((o) => o.clientAlgoId === stop.clientId);
    step('stop-on-exchange', { endpoint: 'GET /fapi/v1/openAlgoOrders', found: !!mine, algoId: mine?.algoId, algoStatus: mine?.algoStatus, triggerPrice: mine?.triggerPrice, closePosition: mine?.closePosition });
  } else {
    const open = await bx.openOrders(SYMBOL);
    const mine = open.find((o) => o.clientOrderId === stop.clientId);
    step('stop-on-exchange', { endpoint: 'GET /fapi/v1/openOrders', found: !!mine, orderId: mine?.orderId, status: mine?.status, stopPrice: mine?.stopPrice });
  }

  const closeId = `cc-rt-${runId}`;
  const [close, closeMs] = await timed(() => bx.reduceOnlyClose(SYMBOL, 'SELL', toStep(Math.abs(pos.positionAmt), f.stepSize), closeId));
  step('close', { orderId: close.orderId, clientOrderId: close.clientOrderId, status: close.status, executedQty: close.executedQty, avgPrice: close.avgPrice, updateTime: close.updateTime, reduceOnly: close.raw.reduceOnly, sendToAcceptMs: closeMs });

  const after = await bx.position(SYMBOL);
  step('position-after', { ...after });
  if (stop.endpoint === 'algoOrder') {
    const still = (await bx.openAlgoOrders(SYMBOL)).find((o) => o.clientAlgoId === stop.clientId);
    step('stop-after-flat', { endpoint: 'GET /fapi/v1/openAlgoOrders', stillOpen: !!still, algoStatus: still?.algoStatus ?? null });
  }

  const cancel = await bx.cancelDisasterStop(SYMBOL, stop);
  step('disaster-stop-cancel', { endpoint: stop.endpoint, ...cancel, onlyAfterPositionZero: after.positionAmt === 0 });

  const summary = {
    what: 'Close Call keyed testnet round trip: open -> disaster stop -> reduce-only close -> cancel stop',
    host: bx.baseUrl,
    symbol: SYMBOL,
    qty: QTY,
    disasterStopAcceptedOn: stop.endpoint === 'order' ? 'POST /fapi/v1/order' : 'POST /fapi/v1/algoOrder',
    disasterStopAttempts: stop.attempts,
    openOrderId: open.orderId,
    openAvgPrice: open.avgPrice,
    closeOrderId: close.orderId,
    closeClientOrderId: close.clientOrderId,
    closeStatus: close.status,
    closeExecutedQty: close.executedQty,
    closeAvgPrice: close.avgPrice,
    closeExchangeTime: close.updateTime,
    closeSendToAcceptMs: closeMs,
    positionAfter: after.positionAmt,
    steps,
  };
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = join(EVIDENCE_DIR, `roundtrip-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(summary, null, 2) + '\n');
  console.log(`\nwrote ${file}`);
}

main().catch((e) => {
  console.error('ROUNDTRIP FAILED', errInfo(e));
  process.exit(1);
});
