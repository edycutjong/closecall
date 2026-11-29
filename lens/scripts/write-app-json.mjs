// Writes app.json with the network whitelist = the build-time backend origin (VITE_BACKEND_ORIGIN, default
// http://localhost:8787). A user-typed URL would be blocked by the Even Realities App, so the origin is fixed at build time.
import { writeFileSync } from 'node:fs';

const origin = new URL(process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8787').origin;
const app = {
  package_id: 'dev.edycu.closecall',
  edition: '202601',
  name: 'Close Call',
  version: '0.1.0',
  min_app_version: '2.2.10',
  min_sdk_version: '0.0.16',
  entrypoint: 'index.html',
  permissions: [
    {
      name: 'network',
      desc: 'Talks only to your own Close Call backend (candle-close stop rule, Binance Futures testnet).',
      whitelist: [origin],
    },
  ],
  supported_languages: ['en'],
};
writeFileSync(new URL('../app.json', import.meta.url), JSON.stringify(app, null, 2) + '\n');
console.log(`app.json: network whitelist = [${origin}]`);
