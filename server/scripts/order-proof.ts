/**
 * Read-only proof for the demo video: re-asks Binance Futures TESTNET about the close order of a recorded run and prints
 * the exchange's own answer (status, reduceOnly, updateTime, HTTP Date header) next to the run's timing line, then the
 * live position and open algo stops. Places and cancels nothing.
 *
 *   npx tsx scripts/order-proof.ts <run-record.json>   (a live-cycle-*.json or sim/p1b-cycle-*.json under evidence/)
 */
import { readFileSync } from 'node:fs';
import { BinanceClient, exchangeDateOf } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';

const file = process.argv[2];
if (!file) throw new Error('usage: npx tsx scripts/order-proof.ts <run-record.json>');

/** First object in the record that carries a decided close: clientOrderId + boundary (the shape both run scripts write). */
function findClose(o: any): any {
  if (!o || typeof o !== 'object') return null;
  if (typeof o.clientOrderId === 'string' && typeof o.boundary === 'number') return o;
  for (const v of Array.isArray(o) ? o : Object.values(o)) {
    const hit = findClose(v);
    if (hit) return hit;
  }
  return null;
}

const close = findClose(JSON.parse(readFileSync(file, 'utf8')));
if (!close) throw new Error(`no closed-bar record (clientOrderId + boundary) in ${file}`);
const symbol = close.symbol ?? 'BTCUSDT';
const ms = (t: unknown) => (typeof t === 'number' ? `+${t - close.boundary} ms` : 'n/a');
const utc = (t: number) => new Date(t).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

console.log(`run       ${file}`);
console.log(`timing    close ${utc(close.boundary)} → k.x ${ms(close.kxSeenAt)} → send ${ms(close.sendAt)} → accepted ${typeof close.boundaryToOrderAcceptedMs === 'number' ? `+${close.boundaryToOrderAcceptedMs} ms` : 'n/a'}`);

const bx = new BinanceClient({ creds: loadCredentials()!, evidence: () => {} });
await bx.syncTime();
const o = await bx.queryOrder(symbol, close.clientOrderId);
if (!o) throw new Error(`exchange does not know ${close.clientOrderId}`);
const raw = o.raw as Record<string, unknown>;
console.log(`exchange  GET /fapi/v1/order  Date: ${exchangeDateOf(raw) ?? 'n/a'}`);
console.log(`          orderId ${o.orderId} · ${raw.type} ${raw.side} · reduceOnly ${raw.reduceOnly} · status ${o.status} · qty ${o.executedQty} · avgPrice ${o.avgPrice} · updateTime ${utc(o.updateTime)}`);
const p = await bx.position(symbol);
console.log(`position  ${symbol} ${p.positionAmt}`);
console.log(`algo      open stops: ${(await bx.openAlgoOrders(symbol)).length}`);
