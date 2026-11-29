// Writes app.json with the network whitelist = the build-time backend origin (VITE_BACKEND_ORIGIN, default
// http://localhost:8787). A user-typed URL would be blocked by the Even Realities App, so the origin is fixed at build time.
import { readFileSync, writeFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const origin = new URL(process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:8787').origin;
const local = /^(localhost|127\.|\[::1\])/.test(new URL(origin).hostname) || origin.startsWith('http:');
const app = {
  package_id: 'dev.edycu.closecall',
  edition: '202601',
  name: 'Close Call',
  version: pkg.version,
  min_app_version: '2.2.10',
  min_sdk_version: '0.0.16',
  entrypoint: 'index.html',
  permissions: [
    {
      name: 'network',
      desc: (local ? 'SIMULATOR BUILD (local origin). ' : '') + 'Talks only to your own Close Call backend (candle-close stop rule, Binance Futures testnet).',
      whitelist: [origin],
    },
  ],
  supported_languages: ['en'],
};
writeFileSync(new URL('../app.json', import.meta.url), JSON.stringify(app, null, 2) + '\n');
console.log(`app.json: network whitelist = [${origin}]`);
if (local) {
  console.warn(`WARNING: ${origin} is a local / cleartext origin. This pack works in the simulator only. For a phone, build with
  VITE_BACKEND_ORIGIN=https://<host that reaches your Close Call server> (the same value feeds this whitelist and the lens).`);
}
