/**
 * Close Call backend. Runs where YOUR Binance Futures TESTNET key lives; the key never leaves this machine.
 *   npm start                     # http://localhost:8787, prints a 6-digit pairing code
 *   CC_FORCE_REST=1 npm start     # disable the kline WebSocket: every close decided from the REST row (evidence run)
 */
import { BinanceClient } from './binance.js';
import { loadCredentials, PORT } from './config.js';
import { KlineWatcher } from './klines.js';
import { Pairing } from './pairing.js';
import { CloseCallService } from './service.js';
import { Store } from './store.js';
import { createApi } from './api.js';

const creds = loadCredentials();
if (!creds) {
  console.error('Close Call needs a Binance USD-M Futures TESTNET key (https://testnet.binancefuture.com).');
  console.error('Put BINANCE_TESTNET_KEY and BINANCE_TESTNET_SECRET in ~/.config/binance/testnet.env (outside the repo).');
  process.exit(2);
}

const store = new Store();
const exchange = new BinanceClient({ creds });
const forceRest = process.env.CC_FORCE_REST === '1';
const svc = new CloseCallService({
  exchange,
  store,
  fireEvidence: process.env.CC_FIRE_EVIDENCE !== '0',
  watcherFactory: (symbol, interval, now) => new KlineWatcher({ symbol, interval, now, disableWs: forceRest }),
});
const pairing = new Pairing(store.state.tokenHashes, () => store.save());
const { server } = createApi(svc, pairing);

svc.on('event', (e) => console.log(`[${new Date(e.at).toISOString()}] ${e.kind}: ${e.text}`));
svc.on('error', (e) => console.error('poll error:', (e as Error).message));
// A stray rejection must not kill a stop-loss daemon (Node's default exits): log it and keep the rule running. While a
// rule is armed its disaster stop sits on the exchange regardless of this process.
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e instanceof Error ? e.message : e));

await svc.start();
server.listen(PORT, () => {
  const code = pairing.issue();
  console.log(`Close Call backend on port ${PORT}, all interfaces (http://localhost:${PORT}; pairing + bearer token required, do not expose it)  (Binance Futures TESTNET only${forceRest ? ', WS disabled: REST fallback' : ''})`);
  console.log(`Pairing code: ${code}  (single use, 5 min; new one: curl -XPOST localhost:${PORT}/api/pair/new)`);
  console.log(`Lost phone? Revoke every paired lens: curl -XPOST localhost:${PORT}/api/pair/revoke`);
});

svc.on('pair-code', (code) => console.log(`Pairing code: ${code}  (single use, 5 min)`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    svc.stop();
    server.close();
    process.exit(0);
  });
}
