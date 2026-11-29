/**
 * Close Call lens — the glasses side. One full-screen event-capture container behind three text lines (state / number /
 * action), the contextual menu (`Arm close rule`, `Disarm`), and the gestures:
 *   click (temple or R1 ring — same CLICK_EVENT, never filtered by source) = skip this close (veto, this bar only)
 *   long press = arm · double click = back from a result card, else the system exit dialog (root page)
 * The server holds the rule and the timer; this file only renders what it sends and forwards the gestures.
 */
import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk';
import { api, connect, getToken, type Msg, type Conn } from './backend';
import { mountPhonePage } from './phone';
import { view, isResultEvent, type Lines, type ViewInput } from './screens';
import { guardShouldCancel } from './guard';

const log = (...a: unknown[]) => console.log('[closecall]', ...a);
const bridge = await waitForEvenAppBridge();

// Layout: 576×288. Three lines, each its own container so brightness can differ (line 1 bright, 2 mid, 3 dim).
const LINE_Y = [40, 116, 192];
const LINE_H = 64;
const BRIGHT = [4, 3, 2];
const lineBox = (i: number, content: string) =>
  new TextContainerProperty({
    xPosition: 8,
    yPosition: LINE_Y[i],
    width: 560,
    height: LINE_H,
    borderWidth: 0,
    borderColor: 0,
    paddingLength: 4,
    containerID: 2 + i,
    containerName: `l${i + 1}`,
    content,
    textColor: BRIGHT[i],
    isEventCapture: 0,
    zOrderIndex: 1 + i, // unique per page (SDK + simulator reject duplicates)
  });

const MENU = { menuItems: [{ itemName: 'Arm close rule', itemID: 1 }, { itemName: 'Disarm', itemID: 2 }] };

const ui: ViewInput = { paired: !!getToken(), connected: false, state: null, frame: null, now: Date.now(), dismissedAt: 0, tooLateUntil: 0, away: null };
const first = view(ui);
const created = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 4,
    textObject: [
      // The capture container sits behind the lines and owns every touchpad event.
      new TextContainerProperty({ xPosition: 0, yPosition: 0, width: 576, height: 288, borderWidth: 0, borderColor: 0, paddingLength: 0, containerID: 1, containerName: 'cap', content: ' ', isEventCapture: 1, zOrderIndex: 0 }),
      lineBox(0, first.l1),
      lineBox(1, first.l2),
      lineBox(2, first.l3),
    ],
    menuObject: MENU as any,
  }),
);
if (created !== 0) console.error('[closecall] createStartUpPageContainer failed', created);
log('ready', first.id, 'create', created);

let shown: Lines = first;
function render() {
  ui.now = Date.now();
  const next = view(ui);
  const keys = ['l1', 'l2', 'l3'] as const;
  keys.forEach((k, i) => {
    if (next[k] !== shown[k]) {
      // Empty content would leave the old text; one space blanks the line.
      bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 2 + i, containerName: `l${i + 1}`, content: next[k] || ' ' }));
    }
  });
  if (next.id !== shown.id || next.l1 !== shown.l1) log('screen', next.id, JSON.stringify([next.l1, next.l2, next.l3]));
  shown = next;
  phone?.update(ui);
}

// Reconnect card: remember when we last saw the server; on reconnect say what happened while away.
const SEEN_KEY = 'closecall.seen';
let seenWrittenAt = 0;
let awaitingFirstState = false;
function markSeen(serverNow: number) {
  if (Date.now() - seenWrittenAt < 2000) return;
  seenWrittenAt = Date.now();
  try {
    localStorage.setItem(SEEN_KEY, String(serverNow));
  } catch {
    /* storage unavailable */
  }
}

function onMsg(m: Msg) {
  if (m.type === 'state') {
    if (awaitingFirstState) {
      awaitingFirstState = false;
      const seen = Number(localStorage.getItem(SEEN_KEY) ?? 0);
      const e = m.lastEvent;
      if (seen && e?.kind === 'closed' && e.at > seen) ui.away = { kind: 'while-away', at: Date.now() };
      else if (seen && m.rule && m.serverNow - seen > 10_000) ui.away = { kind: 'still-armed', at: Date.now() };
      if (ui.away) log('away', ui.away.kind, 'seen', seen, 'serverNow', m.serverNow);
    }
    ui.state = m;
    ui.frame = m.frame;
    markSeen(m.serverNow);
  } else if (m.type === 'frame') {
    ui.frame = m;
    if (ui.state) ui.state.frame = m;
    markSeen(m.serverNow);
  } else if (m.type === 'event') {
    log('event', m.event?.kind, m.event?.text);
  }
  render();
}

let conn: Conn | null = null;
const startWs = () =>
  connect(onMsg, (st) => {
    ui.connected = st === 'open';
    if (st === 'open') awaitingFirstState = true;
    log('ws', st);
    render();
  });
conn = ui.paired ? startWs() : null;

// Dev/simulator pairing: `?pair=<code>` redeems the code through the same /api/pair call as the phone form (the simulator's
// automation API cannot type into the WebView). The code is still single-use, 5-minute, printed only on the server terminal.
const q = new URLSearchParams(location.search);
const urlCode = q.get('pair');
if (urlCode && /^\d{6}$/.test(urlCode)) {
  void api.pair(urlCode).then((r) => {
    log('url-pair', r.token ? 'ok' : r.error ?? r.status);
    if (r.token) {
      ui.paired = true;
      conn?.stop();
      conn = startWs();
      render();
    }
  });
}
// Simulator probe (spec: "does the simulator enforce the app.json network whitelist?"): an origin NOT in the whitelist.
if (q.get('probe') === 'whitelist') {
  void fetch('https://example.com/', { mode: 'no-cors' })
    .then((r) => log('whitelist-probe', 'reached', r.type))
    .catch((e) => log('whitelist-probe', 'blocked', String(e)));
}
const phone = mountPhonePage({
  onPaired: () => {
    ui.paired = true;
    conn?.stop();
    conn = startWs();
    render();
  },
  onUnpaired: () => {
    ui.paired = false;
    conn?.stop();
    conn = null;
    ui.state = null;
    render();
  },
});

// The "too late" overlay and the reconnect card expire on the local clock.
setInterval(() => {
  if (ui.tooLateUntil && Date.now() >= ui.tooLateUntil) {
    ui.tooLateUntil = 0;
    render();
  }
}, 250);

function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null;
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT; // the SDK omits eventType for a plain click (value 0)
}

/** Veto in-band over the WS (one hop, no HTTP handshake); REST when the socket is down. Logs the measured round trip. */
let lastVeto: { at: number; bar?: number; ok?: boolean } | null = null;
async function sendVeto(tapAt: number) {
  const bar = ui.frame?.phase?.barOpenTime;
  lastVeto = { at: tapAt, bar };
  let r: any;
  let via = 'ws';
  try {
    r = conn?.isOpen() ? await conn.request({ type: 'veto', source: 'glasses', barOpenTime: bar }, 1500) : null;
  } catch {
    r = null;
  }
  if (!r) {
    via = 'rest';
    r = await api.veto('glasses', bar).catch(() => null);
  }
  const rtt = Date.now() - tapAt;
  log('veto-result', JSON.stringify({ via, rttMs: rtt, ok: r?.ok ?? null, reason: r?.reason ?? null, tapAt, serverAt: r?.veto?.at ?? r?.serverNow ?? null }));
  if (lastVeto && lastVeto.at === tapAt) lastVeto.ok = !!r?.ok;
  if (r && !r.ok && r.reason === 'too-late') {
    ui.tooLateUntil = Date.now() + 2000;
    render();
  }
}

/** Menu-gesture guard: the OS menu gesture starts with a tap. If that tap became a veto and the menu (or a long press)
 *  follows within VETO_GUARD_MS, take the veto back. The server only evaluates vetoes at boundary + grace. */
function maybeCancelVeto(trigger: string) {
  if (!guardShouldCancel(lastVeto, Date.now())) return;
  const bar = lastVeto!.bar;
  lastVeto = null;
  log('veto-guard', trigger, 'cancelling veto for bar', bar);
  void (conn?.isOpen() ? conn.request({ type: 'veto-cancel', barOpenTime: bar }, 1500) : api.cancelVeto(bar)).then((r) => log('veto-cancel-result', JSON.stringify(r)));
}

let longPressHandled = false;
bridge.onEvenHubEvent((event) => {
  const menuItem = event.menuItemClickEvent?.itemID;
  if (menuItem !== undefined) {
    log('menu', menuItem);
    if (menuItem === 1) void api.arm('menu').then((r) => log('arm-result', r.ok, r.reason ?? ''));
    else if (menuItem === 2) void api.disarm('menu').then((r) => log('disarm-result', r.ok, r.message ?? ''));
    return;
  }
  const sys = eventTypeOf(event.sysEvent);
  const txt = eventTypeOf(event.textEvent);
  const t = sys ?? txt;
  if (t === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
    log('foreground-enter');
    maybeCancelVeto('menu-open');
    return;
  }
  if (t === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    log('foreground-exit'); // overlay closed; the page stayed mounted — nothing to stop, nothing to restart
    render();
    return;
  }
  if (t === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    log('double-click', shown.id);
    const e = ui.state?.lastEvent;
    if (ui.away && ui.away.at > ui.dismissedAt) {
      ui.dismissedAt = Math.max(ui.away.at, ui.dismissedAt);
      ui.away = null;
      render();
    } else if (isResultEvent(e) && e.at > ui.dismissedAt && !['countdown', 'countdown-skipped', 'grace', 'reading', 'closing', 'too-late'].includes(shown.id)) {
      // Any result card: double-tap = back to the resting card. Only a resting card double-tap opens the exit dialog.
      ui.dismissedAt = e.at;
      render();
    } else bridge.shutDownPageContainer(1); // root page: system exit dialog
    return;
  }
  if (t === OsEventTypeList.LONG_PRESS_EVENT) {
    maybeCancelVeto('long-press');
    if (!longPressHandled) {
      longPressHandled = true; // arm on the first long-press event per press; ignore repeats until release
      log('long-press');
      if (!ui.state?.rule) void api.arm('long-press').then((r) => log('arm-result', r.ok, r.reason ?? ''));
    }
    return;
  }
  if (t === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) {
    longPressHandled = false;
    return;
  }
  if (t === OsEventTypeList.CLICK_EVENT) {
    const tapAt = Date.now();
    log('click', tapAt, shown.id);
    // Only an armed rule has anything to skip; the server decides window / too-late.
    if (ui.state?.rule || ui.frame?.activity?.kind === 'closing') void sendVeto(tapAt);
  }
});

