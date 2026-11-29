/** Safety net after an interrupted live run: close any BTCUSDT testnet position reduce-only and cancel leftover algo stops.  npx tsx scripts/flatten.ts */
import { BinanceClient } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
const bx = new BinanceClient({ creds: loadCredentials()! });
await bx.syncTime();
const p = await bx.position('BTCUSDT');
console.log('pos', p.positionAmt);
if (p.positionAmt !== 0) { const r = await bx.reduceOnlyClose('BTCUSDT', p.positionAmt > 0 ? 'SELL' : 'BUY', String(Math.abs(p.positionAmt)), `cc-sim-flat-${Date.now()}`); console.log('closed', r.status, r.orderId); }
const algos = await bx.openAlgoOrders('BTCUSDT'); console.log('open algo', algos.length, JSON.stringify(algos.map((a:any)=>a.clientAlgoId)));
for (const a of algos) console.log('cancel', a.clientAlgoId, await bx.cancelStopEverywhere('BTCUSDT', a.clientAlgoId));
console.log('open orders', (await bx.openOrders('BTCUSDT')).length);
