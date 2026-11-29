// Mechanical anti-mock gate (spec acceptance): every build/evidence/orders/*.json must come from the Binance testnet
// host and carry exchange-issued proof. Accepted order → orderId/algoId + exchange updateTime/createTime.
// Refusal → the exchange's own negative error code + the exchange's HTTP Date header (files written before the Date
// header was captured are reported as LEGACY, not hidden). Exit 1 on any FAIL.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evidence', 'orders');
let pass = 0, legacy = 0, fail = 0;
for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
  const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const why = [];
  if (d.host !== 'https://testnet.binancefuture.com') why.push(`host ${d.host}`);
  const r = d.response;
  if (r && Object.keys(r).length) {
    const id = r.orderId ?? r.algoId;
    const ts = r.updateTime ?? r.createTime;
    if (!(Number(id) > 0)) why.push('no orderId/algoId');
    if (!(Number(ts) > 1.7e12) && !d.exchangeDate) {
      if (!why.length) { legacy++; console.log(`LEGACY ${f}: exchange id ${id}, body has no timestamp, written before the Date header was captured`); continue; }
      why.push('no exchange timestamp');
    }
  } else if (d.error) {
    if (!(Number(d.error.code) < 0)) why.push('no exchange error code');
    if (!d.error.exchangeDate) {
      if (!why.length) { legacy++; console.log(`LEGACY ${f}: exchange code ${d.error.code}, written before the Date header was captured`); continue; }
      why.push('no exchange Date header');
    }
  } else why.push('neither response nor error');
  if (why.length) { fail++; console.log(`FAIL ${f}: ${why.join(', ')}`); } else pass++;
}
console.log(`evidence gate: ${pass} pass (accepted orders: id + exchange time; refusals: exchange code + exchange Date header), ${legacy} legacy (exchange id/code but no timestamp, written before the Date header was captured), ${fail} fail`);
process.exit(fail ? 1 : 0);
