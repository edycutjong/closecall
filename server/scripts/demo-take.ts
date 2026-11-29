/**
 * The demo-video take: one continuous Close Call session in the Even Hub SIMULATOR against Binance Futures TESTNET on
 * 1m DEMO bars, with the glasses framebuffer recorded the whole time. Every glasses gesture goes through the simulator's automation
 * API (the touchpad gestures a wearer makes); the staged line + 1m interval are set through the backend's /api/prefs (the phone page's
 * Arm button sends the same line and interval to /api/arm). Nothing is injected into the lens's state.
 *
 *   CC_FRAMES_DIR=/path/to/frames npx tsx scripts/demo-take.ts      (needs ~/.config/binance/testnet.env)
 *
 * Sequence (all real, all on testnet):
 *   open 0.002 BTC long → boot server + lens + simulator, pair → phone page shows the prefilled line →
 *   STAGED line (CC_STAGE_ABOVE USDT above the mark, so the 1m close lands below it) + 1m demo interval →
 *   long press = arm (the server places the disaster stop on Binance first) →
 *   bar A: countdown → ONE tap at ≈0:10 left → skipped → Vetoed (nothing sent) →
 *   bar B: countdown, no input → Closing → Closed (reduce-only MARKET close; the server writes evidence/fires/) →
 *   phase K (optional): open again, long press = arm, SIGKILL the server → lens goes Offline → a signed
 *   GET /fapi/v1/openAlgoOrders still lists the disaster stop → this script cancels it and closes the position.
 *
 * Writes evidence/demo/take-<ts>.json (timeline, screens, inputs, the server's event log, order evidence files created,
 * frame index) and, under CC_FRAMES_DIR, every DISTINCT glasses framebuffer as it changed (RGBA PNG, 576×288) plus
 * phone-page (webview) stills. The breach is staged; the run record says so.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BinanceClient, exchangeDateOf } from '../src/binance.js';
import { loadCredentials } from '../src/config.js';
import { EVIDENCE_DIR } from '../src/evidence.js';

const SYMBOL = 'BTCUSDT';
const QTY = '0.002';
const STAGE_ABOVE = Number(process.env.CC_STAGE_ABOVE ?? 150);
const WITH_KILL = process.env.CC_NO_KILL !== '1';
const SIM = 'http://127.0.0.1:9898';
const API = 'http://localhost:8787';
const LENS_DIR = resolve(import.meta.dirname, '..', '..', 'lens');
const RUN = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = join(EVIDENCE_DIR, 'demo');
const FR = process.env.CC_FRAMES_DIR ?? `/tmp/closecall-take-${RUN}`;
const STATE_FILE = `/tmp/closecall-take-${RUN}.json`;
for (const d of [OUT, join(FR, 'glasses'), join(FR, 'webview')]) mkdirSync(d, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeline: any[] = [];
const mark = (what: string, extra: Record<string, unknown> = {}) => {
  const e = { t: Date.now(), iso: new Date().toISOString(), what, ...extra };
  timeline.push(e);
  console.log(e.iso, what, Object.keys(extra).length ? JSON.stringify(extra).slice(0, 300) : '');
  return e;
};

const procs: ChildProcess[] = [];
function launch(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}, onLine?: (l: string) => void) {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  procs.push(p);
  const feed = (b: Buffer) => String(b).split('\n').filter(Boolean).forEach((l) => onLine?.(l));
  p.stdout!.on('data', feed);
  p.stderr!.on('data', feed);
  return p;
}
function killGroup(p: ChildProcess, sig: NodeJS.Signals) {
  try {
    if (p.pid) process.kill(-p.pid, sig);
  } catch {
    /* gone */
  }
}
process.on('exit', () => procs.forEach((p) => killGroup(p, 'SIGTERM')));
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
const inputs: { action: string; sentAt: number; status: number }[] = [];
const input = async (action: string) => {
  const sentAt = Date.now();
  const r = await fetch(`${SIM}/api/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
  inputs.push({ action, sentAt, status: r.status });
  mark(`input:${action}`, { status: r.status, sentAt });
  return sentAt;
};
let consoleSince = 0;
const consoleAll: any[] = [];
const seenIds = new Set<unknown>();
async function pullConsole() {
  for (let i = 0; i < 20; i++) {
    const before = consoleAll.length;
    const r = await fetch(`${SIM}/api/console?since_id=${consoleSince}`).then((x) => x.json() as Promise<{ entries: any[] }>);
    for (const e of r.entries ?? []) {
      if (seenIds.has(e.id)) continue;
      seenIds.add(e.id);
      consoleAll.push({ ...e, pulledAt: Date.now() });
      consoleSince = Math.max(consoleSince, Number(e.id ?? 0));
    }
    if (consoleAll.length === before) break;
  }
  return consoleAll;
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
const waitScreen = async (ids: string[], timeoutMs: number) => {
  const got = await waitFor(`screen ${ids.join('|')}`, async () => {
    const s = await lastScreen();
    return s && ids.includes(s) ? s : null;
  }, timeoutMs, 120);
  mark('screen-seen', { want: ids, got, sec: secOfMinute() });
  return got;
};

// ---- continuous glasses recorder: every distinct framebuffer, stamped with the midpoint of its request ----
const frames: { t: number; f: string }[] = [];
let samples = 0;
let maxGapMs = 0;
let recording = false;
async function recorder() {
  let lastHash = '';
  let lastOk = 0;
  while (recording) {
    const t0 = Date.now();
    try {
      const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/glasses`, { signal: AbortSignal.timeout(3000) })).arrayBuffer());
      const t = Math.round((t0 + Date.now()) / 2);
      samples++;
      if (lastOk) maxGapMs = Math.max(maxGapMs, t - lastOk);
      lastOk = t;
      const h = createHash('sha1').update(buf).digest('hex');
      if (h !== lastHash) {
        lastHash = h;
        const f = `g${String(frames.length + 1).padStart(5, '0')}.png`;
        writeFileSync(join(FR, 'glasses', f), buf);
        frames.push({ t, f });
      }
    } catch {
      /* simulator busy (webview capture) or gone: next sample */
    }
    const wait = 66 - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
  }
}
const webshots: { label: string; f: string; t: number }[] = [];
async function webShot(label: string) {
  const t0 = Date.now();
  try {
    const buf = Buffer.from(await (await fetch(`${SIM}/api/screenshot/webview`, { signal: AbortSignal.timeout(15_000) })).arrayBuffer());
    const f = `w-${String(webshots.length + 1).padStart(2, '0')}-${label}.png`;
    writeFileSync(join(FR, 'webview', f), buf);
    webshots.push({ label, f, t: Math.round((t0 + Date.now()) / 2) });
    mark(`webshot:${label}`, { f });
  } catch (e) {
    mark(`webshot:${label}:failed`, { error: String(e) });
  }
}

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
  offsetMs = s.serverNow - Math.round((t0 + Date.now()) / 2);
  return s;
}
async function untilSecond(fromSec: number, toSec: number) {
  for (;;) {
    const sec = ((Date.now() + offsetMs) % 60_000) / 1000;
    if (sec >= fromSec && sec < toSec) return;
    await sleep(20);
  }
}
const secOfMinute = () => (((Date.now() + offsetMs) % 60_000) / 1000).toFixed(2);
const ordersDir = join(EVIDENCE_DIR, 'orders');
const firesDir = join(EVIDENCE_DIR, 'fires');
const ls = (d: string) => {
  try {
    return new Set(readdirSync(d));
  } catch {
    return new Set<string>();
  }
};

const record: Record<string, any> = {
  what: 'Close Call demo-video take: Even Hub simulator 0.9.5 (automation API = touchpad gestures) against Binance USD-M Futures TESTNET, 1m DEMO bars. The breach is STAGED: the line is set above the mark so the 1m close lands below it. No G2 hardware.',
  staged: { stageAboveUsdt: STAGE_ABOVE },
};
let serverProc: ChildProcess | null = null;
let bxRef: BinanceClient | null = null;

async function main() {
  const creds = loadCredentials();
  if (!creds) throw new Error('no testnet key in ~/.config/binance/testnet.env');
  const bx = new BinanceClient({ creds });
  bxRef = bx;
  await bx.syncTime();
  for (const url of [`${SIM}/api/ping`, `${API}/api/state`, 'http://localhost:5173/']) {
    const busy = await fetch(url, { signal: AbortSignal.timeout(800) }).then(() => true, () => false);
    if (busy) throw new Error(`port already in use (${url}) — stop the earlier run first`);
  }
  const ordersBefore = ls(ordersDir);
  const firesBefore = ls(firesDir);

  // 1. Position first, so the server's first poll already shows it.
  const before = await bx.position(SYMBOL);
  if (before.positionAmt !== 0) throw new Error(`refusing: a ${SYMBOL} position is already open (${before.positionAmt})`);
  const open = await bx.marketOpen(SYMBOL, 'BUY', QTY, `cc-take-open-${Date.now()}`);
  opened = true;
  record.open = { orderId: open.orderId, avgPrice: open.avgPrice, executedQty: open.executedQty, exchangeTime: open.updateTime };
  mark('position-opened', record.open);

  // 2. Server (fresh state file), lens dev server, simulator; recorder from the first frame.
  serverProc = launch('npx', ['tsx', 'src/index.ts'], resolve(import.meta.dirname, '..'), { CC_STATE_FILE: STATE_FILE }, (l) => {
    const m = l.match(/Pairing code: (\d{6})/);
    if (m) codes.push(m[1]!);
    if (!/Pairing code/.test(l)) console.log('  [server]', l.slice(0, 200));
  });
  const lensCode = await waitFor('pairing code', () => codes[0], 30_000);
  launch('npx', ['vite', '--port', '5173', '--strictPort'], LENS_DIR, {}, () => {});
  await waitFor('vite', async () => (await fetch('http://localhost:5173/')).ok, 30_000);
  launch('evenhub-simulator', [`http://localhost:5173/?pair=${lensCode}`, '--automation-port', '9898'], LENS_DIR, {}, (l) => console.log('  [sim]', l.slice(0, 160)));
  await waitFor('simulator ping', async () => (await fetch(`${SIM}/api/ping`)).ok, 60_000, 500);
  recording = true;
  const rec = recorder();
  await waitFor('lens ready', async () => (await pullConsole()).some((e) => /\[closecall\] ready/.test(consoleText(e))), 60_000, 500);
  mark('lens-ready');
  await fetch(`${API}/api/pair/new`, { method: 'POST' });
  token = (await call('/api/pair', { code: await waitFor('second code', () => codes[1], 10_000) })).token;
  if (!token) throw new Error('driver pairing failed');
  await waitFor('lens paired', async () => (await pullConsole()).some((e) => /url-pair ok/.test(consoleText(e))), 20_000);
  let s = await measureOffset();
  mark('offset', { offsetMs });

  // 3. Phone page: the prefilled line as the server suggests it, then the STAGED line + 1m demo interval.
  s = await waitFor('position in state', async () => {
    const st = await call('/api/state');
    return st.position?.amt ? st : null;
  }, 30_000, 500);
  await waitScreen(['position'], 20_000);
  await sleep(1500);
  await webShot('prefill');
  record.prefillState = { position: s.position, prefs: s.prefs ?? null, defaultLine: s.defaultLine ?? null };
  s = await call('/api/state');
  const line = Math.round((s.position.mark + STAGE_ABOVE) * 10) / 10;
  await call('/api/prefs', { interval: '1m', line, side: 'LONG' });
  record.staged = { ...record.staged, line, markAtStaging: s.position.mark };
  mark('prefs-staged', { line, interval: '1m', staged: `${STAGE_ABOVE} USDT above mark ${s.position.mark}` });
  await sleep(1500);
  await webShot('staged');

  // 4. Arm with a long press early in a minute, so the arm lands well before the 20 s countdown window.
  await untilSecond(2, 9);
  await input('long_press');
  await sleep(150);
  await input('long_press_release');
  await waitScreen(['armed'], 15_000);
  const armedState = await call('/api/state');
  record.armed = { rule: armedState.rule ?? null, sec: secOfMinute() };
  mark('armed', { rule: armedState.rule });
  await sleep(800);
  await webShot('armed');

  // 5. Bar A: countdown → ONE tap at ≈0:10 left → skipped → Vetoed.
  await waitScreen(['countdown', 'countdown-skipped'], 60_000);
  await untilSecond(49.6, 50.2);
  const tapAt = await input('click');
  await waitScreen(['countdown-skipped'], 5_000).catch(() => mark('skipped-card-not-seen'));
  await waitScreen(['vetoed'], 30_000);
  record.veto = { tapAt, tapSecOfMinute: (((tapAt + offsetMs) % 60_000) / 1000).toFixed(2), log: (await call('/api/state')).log.filter((e: any) => e.kind === 'veto' || e.kind === 'vetoed') };
  mark('vetoed', { veto: record.veto.log.at(-1) });

  // 6. Bar B (up to two more bars if the staged breach failed): no input → Closing → Closed.
  let outcome: string | null = null;
  for (let bar = 2; bar <= 3 && !outcome; bar++) {
    await untilSecond(59.4, 60);
    const end = Date.now() + 25_000;
    while (Date.now() < end) {
      const sc = await lastScreen();
      if (sc && ['closed', 'held', 'not-closed', 'dust', 'missed', 'vetoed'].includes(sc) && Date.now() > end - 23_000) {
        if (sc !== 'vetoed') outcome = sc;
        mark(`bar-${bar}-result`, { screen: sc, sec: secOfMinute() });
        break;
      }
      await sleep(100);
    }
  }
  record.outcome = outcome;
  if (outcome !== 'closed') throw new Error(`no close in bars 2–3 (outcome ${outcome}): staged breach did not hold`);
  await sleep(6000); // hold the Closed card on the recording
  await webShot('after-close');
  const afterClose = await call('/api/state');
  record.serverLogMain = afterClose.log;
  record.positionAfterClose = await bx.position(SYMBOL).then((p) => p.positionAmt);
  record.openAlgoAfterClose = (await bx.openAlgoOrders(SYMBOL)).length;
  mark('after-close', { position: record.positionAfterClose, openAlgo: record.openAlgoAfterClose });

  // 7. Phase K: armed, then the server dies. The disaster stop must still be on Binance.
  if (WITH_KILL) {
    try {
      await input('double_click'); // back from the result card
      const open2 = await bx.marketOpen(SYMBOL, 'BUY', QTY, `cc-take-open2-${Date.now()}`);
      record.kill = { open: { orderId: open2.orderId, avgPrice: open2.avgPrice, exchangeTime: open2.updateTime } };
      mark('kill:position-opened', record.kill.open);
      await waitFor('position again', async () => ((await call('/api/state')).position?.amt ? true : null), 30_000, 500);
      await waitScreen(['position'], 20_000);
      await sleep(1200);
      const sec = Number(secOfMinute());
      if (sec > 28) await untilSecond(1, 20); // keep the arm and the kill out of the countdown window
      await input('long_press');
      await sleep(150);
      await input('long_press_release');
      await waitScreen(['armed'], 15_000);
      const st = await call('/api/state');
      record.kill.rule = st.rule ?? null;
      record.kill.serverLogBeforeKill = st.log.slice(-6);
      await sleep(3000);
      record.kill.killedAt = Date.now();
      killGroup(serverProc!, 'SIGKILL');
      mark('kill:server-SIGKILL');
      await waitScreen(['offline'], 30_000);
      await sleep(4000);
      const algos = await bx.openAlgoOrders(SYMBOL);
      record.kill.afterKill = {
        readAt: Date.now(),
        endpoint: 'GET /fapi/v1/openAlgoOrders',
        exchangeDate: exchangeDateOf(algos),
        stops: algos.map((a: any) => ({ algoId: a.algoId, clientAlgoId: a.clientAlgoId, algoType: a.algoType, orderType: a.orderType, side: a.side, closePosition: a.closePosition, triggerPrice: a.triggerPrice, workingType: a.workingType, algoStatus: a.algoStatus })),
      };
      mark('kill:stop-still-on-exchange', record.kill.afterKill);
      await sleep(3000);
      await webShot('offline');
    } catch (e) {
      record.killError = String(e);
      mark('kill-phase-failed', { error: String(e) });
    }
  }

  recording = false;
  await rec;
  await pullConsole();
  record.offsetMs = offsetMs;
  record.inputs = inputs;
  record.recorder = { dir: 'CC_FRAMES_DIR (local frames, not committed)', distinctFrames: frames.length, samples, maxGapMs, frames };
  record.webshots = webshots;
  record.ordersEvidence = [...ls(ordersDir)].filter((f) => !ordersBefore.has(f)).sort();
  record.firesEvidence = [...ls(firesDir)].filter((f) => !firesBefore.has(f)).sort();
  record.screens = consoleAll.map((e) => ({ at: e.timestamp ?? e.time ?? e.pulledAt, text: consoleText(e) })).filter((e) => /\[closecall\] (screen|click|veto-result|ws )/.test(e.text));
  record.timeline = timeline;
}

async function finish(): Promise<void> {
  try {
    const bx = bxRef ?? (loadCredentials() ? new BinanceClient({ creds: loadCredentials()! }) : null);
    if (bx && opened) {
      await bx.syncTime();
      const cleanup: any = {};
      for (const a of await bx.openAlgoOrders(SYMBOL)) {
        if (String(a.clientAlgoId ?? '').startsWith('cc-')) cleanup[`cancel ${a.clientAlgoId}`] = await bx.cancelStopEverywhere(SYMBOL, a.clientAlgoId);
      }
      const p = await bx.position(SYMBOL);
      if (p.positionAmt !== 0) {
        const c = await bx.reduceOnlyClose(SYMBOL, p.positionAmt > 0 ? 'SELL' : 'BUY', String(Math.abs(p.positionAmt)), `cc-take-cleanup-${Date.now()}`);
        cleanup.close = { orderId: c.orderId, status: c.status, avgPrice: c.avgPrice };
      }
      cleanup.positionAfter = (await bx.position(SYMBOL)).positionAmt;
      cleanup.openAlgoAfter = (await bx.openAlgoOrders(SYMBOL)).length;
      record.cleanup = cleanup;
      console.log('cleanup', JSON.stringify(cleanup));
    }
  } catch (e) {
    record.cleanupError = String(e);
    console.error('cleanup error:', e);
  }
  const file = join(OUT, `take-${RUN}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  console.log('wrote', file, 'frames', FR);
  procs.forEach((p) => killGroup(p, 'SIGTERM'));
  rmSync(STATE_FILE, { force: true });
}

main()
  .catch((e) => {
    console.error('demo-take failed:', e);
    record.error = String(e);
    record.timeline = timeline;
    process.exitCode = 1;
  })
  .finally(async () => {
    recording = false;
    await (finishing ??= finish());
    setTimeout(() => process.exit(), 500);
  });
