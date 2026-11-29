/**
 * Close Call lens — P1a scaffold: bridge + startup page, gestures wired to the backend (click = veto, long press = arm,
 * root double-click = exit), plain three-line rendering of the server state. The designed screens (POSITION / ARMED /
 * COUNTDOWN / CLOSING / RESULT) replace `render()` in src/screens.ts.
 */
import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk';
import { api, connect, getToken, type Msg } from './backend';
import { mountPhonePage } from './phone';

const bridge = await waitForEvenAppBridge();

const main = new TextContainerProperty({
  xPosition: 0,
  yPosition: 0,
  width: 576,
  height: 288,
  borderWidth: 0,
  borderColor: 5,
  paddingLength: 4,
  containerID: 1,
  containerName: 'main',
  content: getToken() ? 'Close Call | connecting' : 'Close Call | pair on phone\nenter the code your server printed',
  isEventCapture: 1,
});
await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [main] }));

let lastText = '';
function show(text: string) {
  if (text === lastText) return;
  lastText = text;
  bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'main', content: text }));
}

let state: any = null;
let frame: any = null;
function render() {
  if (!state) return;
  const ph = frame?.phase;
  const r = state.rule;
  if (ph?.kind === 'countdown' || ph?.kind === 'grace') {
    const s = ph.kind === 'grace' ? 0 : ph.secsLeft;
    show(`${r.label} closes ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}\n${frame.price ?? '?'} ${frame.relation ?? ''} ${r.line}\ntap = skip`);
  } else if (state.lastEvent && frame?.activity?.kind === 'result') show(state.lastEvent.text);
  else if (r) show(`Armed | ${r.label} ${r.side === 'LONG' ? '<' : '>'} ${r.line}\ndisaster stop ${r.stopPrice} on Binance`);
  else if (state.position?.amt) show(`${state.symbol} ${state.position.amt > 0 ? 'LONG' : 'SHORT'} ${Math.abs(state.position.amt)}\nhold to arm | line ${state.defaultLine?.line ?? '?'}`);
  else show('No position | nothing to arm');
}

function onMsg(m: Msg) {
  if (m.type === 'state') {
    state = m;
    frame = m.frame;
  } else if (m.type === 'frame') frame = m;
  render();
}

const startWs = () => connect(onMsg, () => {});
let stopWs = getToken() ? startWs() : null;
mountPhonePage(() => {
  stopWs?.();
  stopWs = startWs();
});

function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null;
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT;
}

let longPressHandled = false;
bridge.onEvenHubEvent((event) => {
  const sys = eventTypeOf(event.sysEvent);
  const txt = eventTypeOf(event.textEvent);
  if (sys === OsEventTypeList.DOUBLE_CLICK_EVENT || txt === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    bridge.shutDownPageContainer(1); // root page: double-click exits
    return;
  }
  if (sys === OsEventTypeList.LONG_PRESS_EVENT) {
    if (!longPressHandled) {
      longPressHandled = true; // arm on the first long-press event per press; ignore repeats until release
      void api.arm('long-press');
    }
    return;
  }
  if (sys === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) {
    longPressHandled = false;
    return;
  }
  if (sys === OsEventTypeList.CLICK_EVENT || txt === OsEventTypeList.CLICK_EVENT) {
    // Never filtered by source: the temple press and the R1 ring arrive as the same CLICK_EVENT.
    void api.veto('glasses', frame?.phase?.barOpenTime);
  }
});
