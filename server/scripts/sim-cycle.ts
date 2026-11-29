/**
 * Full Close Call cycle in the Even Hub SIMULATOR against Binance Futures TESTNET, 1m DEMO bars, driven only through the
 * simulator's automation API (the same touchpad gestures a wearer makes) — nothing is injected into the app's state.
 *
 *   npx tsx scripts/sim-cycle.ts        (needs ~/.config/binance/testnet.env; launches server, vite and the simulator)
 *
 * Sequence: open 0.002 BTC long → server boots and pairs the lens (code redeemed through /api/pair via ?pair=) →
 * POSITION → long press = arm → menu: Disarm → menu: Arm close rule → bar 1 countdown → TAP (veto) → VETOED →
 * bar 2 countdown (menu opened and closed mid-countdown: the countdown keeps running) → no tap → CLOSING → CLOSED
 * (real reduce-only close; the server writes evidence/fires/) → double-tap back → double-tap = system exit dialog.
 *
 * The breach is STAGED (labelled everywhere): the line is set CC_STAGE_ABOVE (default 150) USDT above the mark, so the
 * 1m close lands below a long's line. Writes build/evidence/sim/p1b-*.png + p1b-cycle-<ts>.json (timeline, screens seen,
 * tap → server latency samples, framebuffer line widths).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BinanceClient } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SYMBOL = 'BTCUSDT';
const QTY = '0.002';
const STAGE_ABOVE = Number(process.env.CC_STAGE_ABOVE ?? 150);
const SIM = 'http://127.0.0.1:9898';
const API = 'http://localhost:8787';
const LENS_DIR = resolve(import.meta.dirname, '..', '..', 'lens');
const OUT = join(EVIDENCE_DIR, 'sim');
const RUN = new Date().toISOString().replace(/[:.]/g, '-');
const STATE_FILE = `/tmp/closecall-sim-${RUN}.json`;
mkdirSync(OUT, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeline: any[] = [];
const mark = (what: string, extra: Record<string, unknown> = {}) => {
  const e = { t: Date.now(), iso: new Date().toISOString(), what, ...extra };
  timeline.push(e);
  console.log(e.iso, what, Object.keys(extra).length ? JSON.stringify(extra) : '');
  return e;
};

const procs: ChildProcess[] = [];
function launch(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}, onLine?: (l: string) => void) {
  // Own process group: npx / the simulator wrapper spawn the real binaries as children, so cleanup kills the group.
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  procs.push(p);
  const feed = (b: Buffer) => String(b).split('\n').filter(Boolean).forEach((l) => onLine?.(l));
  p.stdout!.on('data', feed);
  p.stderr!.on('data', feed);
  return p;
}
function cleanup() {
  for (const p of procs) {
    try {
      if (p.pid) process.kill(-p.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
}
process.on('exit', cleanup);
/** Set once THIS run opened the test position: only then may the final cleanup close a position / cancel its stops. */
let opened = false;
let finishing: Promise<void> | null = null;
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void (finishing ??= finish()).then(() => process.exit(130)));

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs: number, everyMs = 250): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch {
      /* not yet */
    }
    await sleep(everyMs);
  }
  throw new Error(`timeout waiting for ${what}`);
}

// ---- simulator automation ----
const input = async (action: string) => {
  const t = Date.now();
  const r = await fetch(`${SIM}/api/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
  mark(`input:${action}`, { status: r.status, sentAt: t });
  return t;
};
let consoleSince = 0;
const consoleAll: any[] = [];
const seenIds = new Set<unknown>();
async function pullConsole() {
  // Drain: keep pulling until a call adds nothing new (a single call may not return the whole backlog).
  for (let i = 0; i < 20 && (await pullOnce()) > 0; i++);
  return consoleAll;
}
async function pullOnce(): Promise<number> {
  const before = consoleAll.length;
  const r = await fetch(`${SIM}/api/console?since_id=${consoleSince}`).then((x) => x.json() as Promise<{ entries: any[] }>);
  // since_id is exclusive on simulator 0.9.x: pass the last id seen (an earlier +1 silently dropped one entry per pull).
  for (const e of r.entries ?? []) {
    if (seenIds.has(e.id)) continue;
    seenIds.add(e.id);
    consoleAll.push(e);
    consoleSince = Math.max(consoleSince, Number(e.id ?? 0));
  }
  return consoleAll.length - before;
}
const consoleText = (e: any) => String(e.message ?? e.text ?? (Array.isArray(e.args) ? e.args.join(' ') : JSON.stringify(e)));
async function lastScreen(): Promise<string | null> {
  await pullConsole();
  for (let i = consoleAll.length - 1; i >= 0; i--) {
    const m = consoleText(consoleAll[i]).match(/\[closecall\] screen (\S+)/);
    if (m) return m[1]!;
  }
  return null;
}
const shots: { file: string; screen: string | null; at: number; label: string }[] = [];
async function shot(label: string) {
  const screen = await lastScreen();
  const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/glasses`)).arrayBuffer());
  const file = `p1b-${String(shots.length + 1).padStart(2, '0')}-${label}.png`;
  writeFileSync(join(OUT, file), buf);
  shots.push({ file, screen, at: Date.now(), label });
  mark(`shot:${label}`, { file, screen });
  return file;
}
async function webShot(label: string) {
  try {
    const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/webview`, { signal: AbortSignal.timeout(15_000) })).arrayBuffer());
    const file = `p1b-phone-${label}.png`;
    writeFileSync(join(OUT, file), buf);
    mark(`webshot:${label}`, { file });
  } catch (e) {
    mark(`webshot:${label}:failed`, { error: String(e) });
  }
}
const waitScreen = async (ids: string[], timeoutMs: number) => {
  const got = await waitFor(`screen ${ids.join('|')}`, async () => {
    const s = await lastScreen();
    return s && ids.includes(s) ? s : null;
  }, timeoutMs, 150);
  mark('screen-seen', { want: ids, got, sec: secOfMinute() });
  return got;
};

// ---- backend ----
let token = '';
const codes: string[] = [];
const call = async (path: string, body?: unknown) => {
  const r = await fetch(API + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json() as Promise<any>;
};
let offsetMs = 0; // backend clock (Binance-offset-corrected) minus this machine's clock
async function measureOffset() {
  const t0 = Date.now();
  const s = await call('/api/state');
  const t1 = Date.now();
  offsetMs = s.serverNow - Math.round((t0 + t1) / 2);
  return s;
}
/** Wait until the bar clock (backend time) is inside [fromSec, toSec) of the minute. */
async function untilSecond(fromSec: number, toSec: number) {
  for (;;) {
    const sec = ((Date.now() + offsetMs) % 60_000) / 1000;
    if (sec >= fromSec && sec < toSec) return;
    await sleep(20);
  }
}
const secOfMinute = () => (((Date.now() + offsetMs) % 60_000) / 1000).toFixed(2);

async function main() {
  const creds = loadCredentials();
  if (!creds) throw new Error('no testnet key in ~/.config/binance/testnet.env');
  const bx = new BinanceClient({ creds });
  await bx.syncTime();

  // 0. A stale simulator / server from an earlier run would answer on these ports and silently hijack the run.
  for (const url of [`${SIM}/api/ping`, `${API}/api/state`, 'http://localhost:5173/']) {
    const busy = await fetch(url, { signal: AbortSignal.timeout(800) }).then(() => true, () => false);
    if (busy) throw new Error(`port already in use (${url}) — stop the earlier run first`);
  }

  // 1. Position first, so the server's first poll already shows it.
  const before = await bx.position(SYMBOL);
  if (before.positionAmt !== 0) throw new Error(`refusing: a ${SYMBOL} position is already open (${before.positionAmt})`);
  const open = await bx.marketOpen(SYMBOL, 'BUY', QTY, `cc-sim-open-${Date.now()}`);
  opened = true;
  mark('position-opened', { orderId: open.orderId, avgPrice: open.avgPrice, executedQty: open.executedQty, exchangeTime: open.updateTime });

  // 2. Server (fresh state file), lens dev server, simulator.
  launch('npx', ['tsx', 'src/index.ts'], resolve(import.meta.dirname, '..'), { CC_STATE_FILE: STATE_FILE }, (l) => {
    const m = l.match(/Pairing code: (\d{6})/);
    if (m) codes.push(m[1]!);
    if (!/Pairing code/.test(l)) console.log('  [server]', l);
  });
  const lensCode = await waitFor('pairing code', () => codes[0], 30_000);
  launch('npx', ['vite', '--port', '5173', '--strictPort'], LENS_DIR, {}, () => {});
  await waitFor('vite', async () => (await fetch('http://localhost:5173/')).ok, 30_000);
  launch('evenhub-simulator', [`http://localhost:5173/?pair=${lensCode}&probe=whitelist`, '--automation-port', '9898'], LENS_DIR, {}, (l) => console.log('  [sim]', l.slice(0, 200)));
  await waitFor('simulator ping', async () => (await fetch(`${SIM}/api/ping`)).ok, 60_000, 500);
  await waitFor('lens ready', async () => (await pullConsole()).some((e) => /\[closecall\] ready/.test(consoleText(e))), 60_000, 500);
  const readyLine = consoleAll.map(consoleText).find((t) => /\[closecall\] ready/.test(t)) ?? '';
  mark('lens-ready', { readyLine });
  if (!/create 0\b/.test(readyLine)) throw new Error(`glasses page not created: ${readyLine}`);

  // Driver's own token (a second single-use code, printed on the server terminal = our child's stdout).
  await fetch(`${API}/api/pair/new`, { method: 'POST' });
  const driverCode = await waitFor('second code', () => codes[1], 10_000);
  token = (await call('/api/pair', { code: driverCode })).token;
  if (!token) throw new Error('driver pairing failed');
  await waitFor('lens paired', async () => (await pullConsole()).some((e) => /url-pair ok/.test(consoleText(e))), 20_000);
  let s = await measureOffset();
  mark('offset', { offsetMs });

  // 3. Staged line + 1m demo interval on the phone settings, then wait for the POSITION card.
  s = await waitFor('position in state', async () => {
    const st = await call('/api/state');
    return st.position?.amt ? st : null;
  }, 30_000, 500);
  const line = Math.round((s.position.mark + STAGE_ABOVE) * 10) / 10;
  await call('/api/prefs', { interval: '1m', line, side: 'LONG' });
  mark('prefs', { line, interval: '1m', staged: `${STAGE_ABOVE} USDT above mark ${s.position.mark}` });
  await waitScreen(['position'], 20_000);
  await sleep(600);
  await shot('position');
  await webShot('paired');

  // 4. Arm inside a fresh bar (seconds 1–12) so arm + menu round fit before the 20 s countdown window.
  await untilSecond(1, 12);
  await input('long_press');
  await sleep(150);
  await input('long_press_release');
  await waitScreen(['armed'], 15_000);
  await sleep(400);
  await shot('armed-longpress');
  // Menu: Disarm (2nd item), then Arm close rule (1st item). Tolerant: a menu layout surprise is logged, not fatal.
  try {
    await input('context_menu');
    await sleep(900);
    await shot('menu-open');
    await input('down');
    await sleep(400);
    await shot('menu-down');
    await input('click');
    await waitScreen(['disarmed'], 8_000);
    await sleep(400);
    await shot('disarmed-menu');
    await input('context_menu');
    await sleep(900);
    await shot('menu-open-2');
    await input('click');
    await waitScreen(['armed'], 10_000);
    await sleep(400);
    await shot('armed-menu');
  } catch (e) {
    mark('menu-path-failed', { error: String(e), screen: await lastScreen() });
    await shot('menu-path-failed');
    const st = await call('/api/state');
    if (!st.rule) {
      // Re-arm through the phone path so the veto / close part of the run still happens (labelled in the timeline).
      mark('rearm-via-phone-after-menu-failure', await call('/api/arm', { via: 'phone' }));
    }
  }
  await webShot('armed');
  mark('armed-at-second', { sec: secOfMinute() });

  // 5. Bar 1: countdown → TAP → skipped → VETOED.
  await waitScreen(['countdown', 'countdown-skipped'], 60_000);
  await untilSecond(44, 46);
  await shot('countdown-0-15');
  await untilSecond(53.2, 53.7); // secsLeft = ceil(6.3..6.8) = 7 → the card reads 0:07
  await shot('countdown-0-07');
  const tapSamples: any[] = [];
  const consoleMark = consoleAll.length;
  for (let i = 0; i < 5; i++) {
    const sentAt = await input('click');
    tapSamples.push({ sentAt });
    if (i === 0) {
      await sleep(500);
      await shot('countdown-skipped');
    } else await sleep(350);
  }
  await waitScreen(['vetoed'], 30_000);
  await sleep(500);
  await shot('vetoed');
  await pullConsole();
  // Latency: automation POST → lens click handler (same machine clock) and lens → backend → lens round trip.
  const clicks = consoleAll.slice(consoleMark).map(consoleText);
  const clickAts = clicks.map((t) => t.match(/\[closecall\] click (\d+)/)).filter(Boolean).map((m) => Number(m![1]));
  const results = clicks.map((t) => t.match(/\[closecall\] veto-result (\{.*\})/)).filter(Boolean).map((m) => JSON.parse(m![1]!));
  // Pair each automation POST with the lens click it produced (first click logged at/after the POST, same machine clock).
  const used = new Set<number>();
  tapSamples.forEach((x) => {
    const click = clickAts.find((c) => c >= x.sentAt - 5 && !used.has(c));
    if (click !== undefined) used.add(click);
    const res = results.find((r) => r.tapAt === click);
    x.lensClickAt = click ?? null;
    x.inputToLensMs = click !== undefined ? click - x.sentAt : null;
    x.result = res ?? null;
    x.lensToBackendRttMs = res?.rttMs ?? null;
    // Only the accepted veto carries its own backend timestamp (later taps echo the first veto's time).
    x.tapToBackendAcceptMs = res?.ok && res.serverAt ? res.serverAt - offsetMs - x.sentAt : null;
  });
  mark('tap-latency', { samples: tapSamples });
  const vetoLog = (await call('/api/state')).log.filter((e: any) => e.kind === 'veto' || e.kind === 'vetoed');
  mark('veto-log', { vetoLog });

  // 6. Bar 2: countdown with the menu opened + closed mid-window; no tap → CLOSING → CLOSED.
  let outcome: string | null = null;
  for (let bar = 2; bar <= 4 && !outcome; bar++) {
    await untilSecond(41, 43);
    await shot(`bar${bar}-countdown-0-18`);
    const wsBefore = consoleAll.filter((e) => /\[closecall\] ws closed/.test(consoleText(e))).length;
    if (bar === 2) {
      await untilSecond(46, 47);
      await input('context_menu');
      await sleep(900);
      await shot('menu-over-countdown');
      await input('context_menu');
      await sleep(900);
      await shot('countdown-after-menu');
      await pullConsole();
      const wsAfter = consoleAll.filter((e) => /\[closecall\] ws closed/.test(consoleText(e))).length;
      mark('menu-mid-countdown', { wsDropped: wsAfter > wsBefore, screenAfter: await lastScreen() });
    }
    await untilSecond(56.5, 57.5);
    await shot(`bar${bar}-countdown-0-03`);
    // Grace / reading / closing are short: sample the framebuffer fast until a result card shows.
    await untilSecond(59.6, 60);
    const end = Date.now() + 25_000;
    const seen = new Set<string>();
    while (Date.now() < end) {
      const sc = await lastScreen();
      if (sc && !seen.has(sc) && ['grace', 'reading', 'closing'].includes(sc)) {
        seen.add(sc);
        await shot(`bar${bar}-${sc}`);
      }
      if (sc && ['closed', 'held', 'not-closed', 'dust', 'missed', 'vetoed'].includes(sc) && Date.now() > end - 24_000) {
        await sleep(500);
        await shot(`bar${bar}-${sc}`);
        if (sc === 'closed' || sc === 'not-closed' || sc === 'dust') outcome = sc;
        break;
      }
      await sleep(120);
    }
    mark(`bar${bar}-done`, { seen: [...seen], outcome });
  }
  if (!outcome) throw new Error('no close happened in bars 2–4 (staged breach did not hold): not a full cycle');
  await webShot('after-close');

  // 7. Double-tap back from the result, then double-tap on the root = the system exit dialog.
  await input('double_click');
  await sleep(1200);
  await shot('after-double-tap');
  await input('double_click');
  await sleep(1500);
  await shot('after-root-double-tap'); // shutDownPageContainer(1); simulator 0.9.5 draws no dialog in the framebuffer

  // 8. Never leave a position or a stop behind.
  const after = await bx.position(SYMBOL);
  if (after.positionAmt !== 0) {
    mark('cleanup-position', { amt: after.positionAmt });
    await call('/api/disarm', { via: 'sim-cleanup' }).catch(() => null);
    await bx.reduceOnlyClose(SYMBOL, after.positionAmt > 0 ? 'SELL' : 'BUY', String(Math.abs(after.positionAmt)), `cc-sim-cleanup-${Date.now()}`);
  }
  const finalState = await call('/api/state');
  await pullConsole();
  const file = join(OUT, `p1b-cycle-${RUN}.json`);
  writeFileSync(file, JSON.stringify({
    what: 'Close Call full cycle in the Even Hub simulator (automation API = touchpad gestures) against Binance Futures TESTNET, 1m DEMO bars. Breach STAGED: line set above the mark.',
    staged: { stageAboveUsdt: STAGE_ABOVE },
    open: { orderId: open.orderId, avgPrice: open.avgPrice, exchangeTime: open.updateTime },
    outcome,
    offsetMs,
    shots,
    timeline,
    serverLog: finalState.log,
    lensConsole: consoleAll.map((e) => ({ id: e.id, t: e.timestamp ?? e.time ?? null, level: e.level ?? null, text: consoleText(e) })),
  }, null, 2) + '\n');
  console.log('wrote', file);
}

async function finish(): Promise<void> {
  try {
    const creds = loadCredentials();
    if (creds && opened) {
      const bx = new BinanceClient({ creds });
      await bx.syncTime();
      const p = await bx.position(SYMBOL);
      if (p.positionAmt !== 0) {
        // This run opened it: never leave the test position behind after a failed run.
        console.error(`cleanup: ${SYMBOL} position still open (${p.positionAmt}) → reduce-only close`);
        await bx.reduceOnlyClose(SYMBOL, p.positionAmt > 0 ? 'SELL' : 'BUY', String(Math.abs(p.positionAmt)), `cc-sim-final-${Date.now()}`);
      }
      // Only Close Call's own stops (client ids start with cc-).
      for (const a of await bx.openAlgoOrders(SYMBOL)) if (String(a.clientAlgoId ?? '').startsWith('cc-')) await bx.cancelStopEverywhere(SYMBOL, a.clientAlgoId);
    }
  } catch (e) {
    console.error('cleanup error:', e);
  }
  cleanup();
  rmSync(STATE_FILE, { force: true });
}

main()
  .catch(async (e) => {
    console.error('sim-cycle failed:', e);
    process.exitCode = 1;
    try {
      await pullConsole();
    } catch {
      /* simulator gone */
    }
    const dump = `/tmp/closecall-sim-failed-${RUN}.json`;
    writeFileSync(dump, JSON.stringify({ error: String(e), timeline, lensConsole: consoleAll.map((x) => ({ id: x.id, text: consoleText(x) })) }, null, 1));
    console.error('failure dump:', dump);
  })
  .finally(async () => {
    await (finishing ??= finish());
    setTimeout(() => process.exit(), 500);
  });
