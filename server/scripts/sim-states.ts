/**
 * RENDER QA of every glasses screen at its LONGEST content, in the Even Hub simulator (P1c).
 *
 *   npx tsx scripts/sim-states.ts        (no Binance key needed; launches a stage backend, vite and the simulator)
 *
 * What this is, and is not: a RENDER harness. A tiny stage backend on :8787 speaks the lens's wire protocol (pair, state,
 * frame, WS veto) and pushes scripted states so rare screens (NOT closed, dust, hedge, offline, reconnect cards...) can be
 * drawn at their longest realistic content: 6-digit BTC prices with a decimal, a 5-decimal quantity, the `1m DEMO` label,
 * 4-digit negative uPnL. It never places an order and its numbers are fixtures, NOT results. The real cycle with real fills is
 * `sim-cycle.ts` (evidence/sim/p1b-*). Writes evidence/sim/p1c-*.png + p1c-states-<ts>.json (exact text per frame).
 * Each frame is driven only through the lens's wire messages and the simulator's automation API (/api/input).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SIM = 'http://127.0.0.1:9898';
const LENS_DIR = resolve(import.meta.dirname, '..', '..', 'lens');
const OUT = join(EVIDENCE_DIR, 'sim');
const RUN = new Date().toISOString().replace(/[:.]/g, '-');
mkdirSync(OUT, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- stage backend ----
let current: any = null;
let vetoReply: any = { ok: true };
const sockets = new Set<WebSocket>();
let acceptWs = true;
let unknownToken = true; // first launch: the stage backend "forgot" the stored token (401) → the lens must show the pairing card
const now = () => Date.now();
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const http = createServer((req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', ...cors });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'OPTIONS') return send(204, {});
  const p = (req.url ?? '').split('?')[0];
  if (p === '/api/pair') return send(200, { token: 'stage-token' });
  if (p === '/api/state') return unknownToken ? send(401, { error: 'unauthorized' }) : send(200, current ?? { serverNow: now() });
  if (p === '/api/veto') return send(200, vetoReply);
  return send(200, { ok: true });
});
const wss = new WebSocketServer({ noServer: true });
http.on('upgrade', (req, socket, head) => {
  if (!acceptWs || unknownToken) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'veto') ws.send(JSON.stringify({ type: 'veto-result', id: m.id, ...vetoReply }));
    });
    if (current) ws.send(JSON.stringify(current)); // like the real server: a full state on every (re)connect
  });
});
const push = (m: any) => {
  current = m;
  for (const s of sockets) s.send(JSON.stringify(m));
};

// ---- fixtures: LONGEST realistic content ----
const rule = (o: any = {}) => ({ id: 'r1', side: 'LONG', line: 109_999.9, interval: '1m', label: '1m DEMO', stopPrice: 104_499.9, vetoes: [], ...o });
const position = { amt: 0.12345, entry: 109_876.5, mark: 109_912.3, uPnl: -1234.56 };
const cd = (secsLeft: number, o: any = {}) => ({
  type: 'frame', serverNow: now(),
  phase: { kind: 'countdown', barOpenTime: 1_000, boundary: now() + secsLeft * 1000, msLeft: secsLeft * 1000, secsLeft, fraction: secsLeft / 20 },
  price: 109_888.8, relation: 'BELOW', activity: { kind: 'idle' }, ...o,
});
const stateOf = (o: any = {}) => ({
  type: 'state', serverNow: now(), symbol: 'BTCUSDT', prefs: { interval: '1m', disasterPct: 5 }, position, defaultLine: { line: 109_500.1, source: 'user', label: 'your line' },
  rule: null, frame: { activity: { kind: 'idle' } }, lastEvent: null, log: [], ...o,
});
const ev = (kind: string, data: any = {}) => ({ at: now(), kind, text: kind, data });
const withEv = (e: any, o: any = {}) => stateOf({ lastEvent: e, log: [e], ...o });

type Scenario = { name: string; want: string; build: () => any; after?: () => Promise<void>; waitMs?: number };
const scenarios: Scenario[] = [
  { name: 'position', want: 'position', build: () => stateOf() },
  { name: 'no-position', want: 'no-position', build: () => stateOf({ position: { amt: 0 } }) },
  { name: 'armed', want: 'armed', build: () => stateOf({ rule: rule() }) },
  { name: 'countdown-wrong-side', want: 'countdown', build: () => stateOf({ rule: rule(), frame: cd(14) }) },
  { name: 'countdown-right-side', want: 'countdown', build: () => stateOf({ rule: rule(), frame: cd(6, { price: 110_012.5, relation: 'ABOVE' }) }) },
  { name: 'countdown-skipped', want: 'countdown-skipped', build: () => stateOf({ rule: rule({ vetoes: [{ barOpenTime: 1_000, at: now() }] }), frame: cd(9) }) },
  { name: 'grace', want: 'grace', build: () => stateOf({ rule: rule(), frame: { ...cd(0), phase: { kind: 'grace', barOpenTime: 1_000, boundary: now(), msLeft: 0, secsLeft: 0, fraction: 0 } } }) },
  { name: 'reading', want: 'reading', build: () => stateOf({ rule: rule(), frame: { type: 'frame', serverNow: now(), phase: { kind: 'reading', barOpenTime: 1_000 }, activity: { kind: 'idle' } } }) },
  { name: 'closing', want: 'closing', build: () => stateOf({ rule: rule(), frame: { type: 'frame', serverNow: now(), activity: { kind: 'closing', close: 109_888.8 } } }) },
  {
    name: 'too-late', want: 'too-late',
    build: () => stateOf({ rule: rule(), frame: { type: 'frame', serverNow: now(), activity: { kind: 'closing', close: 109_888.8 } } }),
    after: async () => { vetoReply = { ok: false, reason: 'too-late' }; await input('click'); },
  },
  { name: 'closed', want: 'closed', build: () => withEv(ev('closed', { qty: 0.12345, avgPrice: 109_876.5, close: 109_888.8, line: 109_999.9, stopCancelled: true }), { position: { amt: 0 } }) },
  { name: 'vetoed', want: 'vetoed', build: () => withEv(ev('vetoed', {}), { rule: rule() }) },
  { name: 'held', want: 'held', build: () => withEv(ev('held', { close: 110_012.5, line: 109_999.9 }), { rule: rule() }) },
  { name: 'not-closed', want: 'not-closed', build: () => withEv(ev('not-closed', { code: -2019, stopPrice: 104_499.9 }), { rule: rule() }) },
  { name: 'closed-by-stop', want: 'closed-by-stop', build: () => withEv(ev('closed-by-disaster-stop'), { position: { amt: 0 } }) },
  { name: 'dust', want: 'dust', build: () => withEv(ev('dust', { remaining: 0.00012 }), { rule: rule() }) },
  { name: 'missed', want: 'missed', build: () => withEv(ev('missed', { stopPrice: 104_499.9 }), { rule: rule() }) },
  { name: 'resume-stale', want: 'resume-stale', build: () => withEv(ev('resume-stale')) },
  { name: 'stop-missing', want: 'stop-missing', build: () => withEv(ev('stop-missing', { code: -2013 }), { rule: rule() }) },
  { name: 'hedge', want: 'hedge', build: () => withEv(ev('arm-refused', { reason: 'hedge-mode' })) },
  { name: 'not-armed', want: 'not-armed', build: () => withEv(ev('arm-refused', { reason: 'stop-refused', code: -4120 })) },
  { name: 'closed-elsewhere', want: 'closed-elsewhere', build: () => withEv(ev('closed-elsewhere', { stopCancelled: true }), { position: { amt: 0 } }) },
  { name: 'flipped', want: 'flipped', build: () => withEv(ev('flipped', { stopCancelled: true })) },
  { name: 'disarmed', want: 'disarmed', build: () => withEv(ev('disarmed')) },
  { name: 'disarm-failed', want: 'disarm-failed', build: () => withEv(ev('disarm-failed', { code: -2011 }), { rule: rule() }) },
  // Offline: the link drops (rule armed underneath).
  {
    name: 'offline', want: 'offline',
    build: () => stateOf({ rule: rule() }),
    after: async () => { acceptWs = false; for (const s of sockets) s.terminate(); },
  },
  // Reconnect while the rule is still armed and > 10 s passed → "Still armed".
  {
    name: 'still-armed', want: 'still-armed',
    build: () => stateOf({ rule: rule(), serverNow: now() + 60_000 }),
    after: async () => { acceptWs = true; },
    waitMs: 20_000,
  },
];

// ---- simulator plumbing ----
const procs: ChildProcess[] = [];
function launch(cmd: string, args: string[], cwd: string) {
  const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  procs.push(p);
  p.stdout!.resume();
  p.stderr!.resume();
  return p;
}
const killAll = () => { for (const p of procs.splice(0)) { try { if (p.pid) process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } } };
process.on('exit', killAll);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { killAll(); process.exit(130); });

const input = (action: string) => fetch(`${SIM}/api/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
const consoleAll: any[] = [];
const seen = new Set<unknown>();
let since = 0;
const text = (e: any) => String(e.message ?? e.text ?? (Array.isArray(e.args) ? e.args.join(' ') : JSON.stringify(e)));
async function pull() {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${SIM}/api/console?since_id=${since}`).then((x) => x.json() as Promise<{ entries: any[] }>);
    let added = 0;
    for (const e of r.entries ?? []) if (!seen.has(e.id)) { seen.add(e.id); consoleAll.push(e); since = Math.max(since, Number(e.id ?? 0)); added++; }
    if (!added) break;
  }
}
function lastScreen(): { id: string; lines: string[] } | null {
  for (let i = consoleAll.length - 1; i >= 0; i--) {
    const m = text(consoleAll[i]).match(/\[closecall\] screen (\S+) (\[.*\])/);
    if (m) return { id: m[1]!, lines: JSON.parse(m[2]!) };
    const r = text(consoleAll[i]).match(/\[closecall\] ready (\S+)/); // the first card is logged by 'ready', not 'screen'
    if (r) return { id: r[1]!, lines: [] };
  }
  return null;
}
async function waitFor<T>(what: string, fn: () => Promise<T | null | false | undefined> | T | null | false | undefined, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v as T; } catch { /* retry */ } await sleep(150); }
  throw new Error(`timeout waiting for ${what}`);
}
const shots: any[] = [];
async function webShot(name: string) {
  const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/webview`, { signal: AbortSignal.timeout(15_000) })).arrayBuffer());
  writeFileSync(join(OUT, `p1c-phone-${name}.png`), buf);
  console.log(`p1c-phone-${name}.png`);
  await sleep(2500); // the WebView capture stalls the lens for a moment; let it drain so a countdown is not read as a silent link
}
async function shoot(name: string, expectId: string) {
  const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/glasses`)).arrayBuffer());
  const file = `p1c-${String(shots.length + 1).padStart(2, '0')}-${name}.png`;
  writeFileSync(join(OUT, file), buf);
  await pull();
  const sc = lastScreen();
  shots.push({ file, expectId, screen: sc?.id ?? null, lines: sc?.lines ?? null });
  console.log(file.padEnd(40), sc?.id, JSON.stringify(sc?.lines));
}

async function startSim(url: string) {
  launch('evenhub-simulator', [url, '--automation-port', '9898'], LENS_DIR);
  await waitFor('simulator ping', async () => (await fetch(`${SIM}/api/ping`)).ok, 60_000);
  await waitFor('lens ready', async () => { await pull(); return consoleAll.some((e) => /\[closecall\] ready/.test(text(e))); }, 60_000);
}

async function main() {
  for (const url of [`${SIM}/api/ping`, 'http://localhost:8787/api/state', 'http://localhost:5173/']) {
    if (await fetch(url, { signal: AbortSignal.timeout(800) }).then(() => true, () => false)) throw new Error(`port already in use (${url})`);
  }
  await new Promise<void>((r) => http.listen(8787, r));
  launch('npx', ['vite', '--port', '5173', '--strictPort'], LENS_DIR);
  await waitFor('vite', async () => (await fetch('http://localhost:5173/')).ok, 30_000);

  // 1. Unpaired first launch: the pairing card (also the very first thing a judge sees).
  await startSim('http://localhost:5173/');
  await sleep(700);
  await shoot('pair', 'pair');
  killAll();
  unknownToken = false;
  await sleep(1500);
  launch('npx', ['vite', '--port', '5173', '--strictPort'], LENS_DIR);
  await waitFor('vite', async () => (await fetch('http://localhost:5173/')).ok, 30_000);
  consoleAll.length = 0; seen.clear(); since = 0;

  // 2. Paired launch (the stage backend accepts any code), no state yet → "connecting".
  await startSim('http://localhost:5173/?pair=123456');
  await waitFor('connecting card', async () => { await pull(); return lastScreen()?.id === 'connecting'; }, 20_000);
  await sleep(600);
  await shoot('connecting', 'connecting');
  await webShot('connecting'); // phone page before the first state: says the server may be down

  // 3. Every scripted screen.
  for (const sc of scenarios) {
    if (sc.name === 'still-armed') {
      // seen (localStorage) must be > 10 s old when the link returns: wait, then reconnect.
      await sleep(11_000);
      push(stateOf({ rule: rule() })); // (no sockets now; keeps `current` fresh for the reconnect)
    }
    // Up to 2 attempts: a state rebuilt with fresh clocks (a countdown pushed into a busy lens can read as stale).
    for (let attempt = 1; attempt <= 2; attempt++) {
      push(sc.build());
      if (sc.after) await sc.after();
      try {
        await waitFor(`screen ${sc.want}`, async () => { await pull(); return lastScreen()?.id === sc.want; }, attempt === 1 ? Math.min(sc.waitMs ?? 8_000, 5_000) : (sc.waitMs ?? 8_000));
        break;
      } catch (e) {
        console.log('  !!', `attempt ${attempt}`, String(e), 'last =', lastScreen()?.id);
      }
    }
    await sleep(500);
    await shoot(sc.name, sc.want);
  }

  // 4. Stale link during a countdown: the frames stop; > 3 s later the glasses must not show a frozen clock.
  acceptWs = true;
  await sleep(2500);
  push(stateOf({ rule: rule(), frame: cd(12) }));
  await waitFor('countdown', async () => { await pull(); return lastScreen()?.id === 'countdown'; }, 8_000);
  await sleep(4500); // no further frames
  await waitFor('stale → offline', async () => { await pull(); return lastScreen()?.id === 'offline'; }, 8_000).catch(() => console.log('  !! stale link did not show offline'));
  await shoot('stale-link', 'offline');

  // 5. The phone page (WebView) with the longest numbers, for the 375 px column + contrast review.
  await webShot('offline');
  // Phone page in two more states (taken last: the WebView capture stalls the lens, so it never sits between two glasses frames).
  for (const [name, m, want] of [['armed', () => stateOf({ rule: rule() }), 'armed'], ['countdown', () => stateOf({ rule: rule(), frame: cd(14) }), 'countdown']] as const) {
    for (let i = 0; i < 2; i++) {
      push(m());
      if (await waitFor(`phone ${want}`, async () => { await pull(); return lastScreen()?.id === want; }, 6_000).then(() => true, () => false)) break;
    }
    await sleep(600);
    await webShot(name);
  }

  const record = { run: RUN, simulator: '0.9.5', note: 'RENDER harness: stage backend + fixture numbers, no orders. Real fills: sim-cycle.ts / evidence/sim/p1b-*', shots };
  writeFileSync(join(OUT, `p1c-states-${RUN}.json`), JSON.stringify(record, null, 2));
  const bad = shots.filter((s) => s.screen !== s.expectId);
  console.log(`\n${shots.length} frames, ${bad.length} not on the expected screen`, bad.map((b) => `${b.file}→${b.screen}`).join(' '));
  killAll();
  http.close();
  process.exit(bad.length ? 1 : 0);
}
main().catch((e) => { console.error(e); console.error(consoleAll.slice(-15).map(text).join('\n')); killAll(); process.exit(1); });
