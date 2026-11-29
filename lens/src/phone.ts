/**
 * Phone-side page (the plugin WebView on the phone, also visible in the simulator): pairing, rule settings (line —
 * your number or the `Last 1H low/high` preset —, interval, disaster distance), Arm / Disarm, a labelled
 * `Fallback: skip this close` button (the act lives on the glasses), the live event log and the safety block.
 * No exchange key ever reaches this page; it only talks to your own server.
 */
import { api, BACKEND_ORIGIN, getToken, setToken } from './backend';
import { fmt, mmss, pnl, type ViewInput } from './screens';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const CSS = `
:root{--bg:#0B0F0C;--lit:#3CFF8F;--dim:#1F7A4A;--soft:#3DBF7E;--amber:#FFB347;--ink:#D8F5E3;--line:#173524}
html,body{background:var(--bg)!important;color:var(--ink)!important}
#app{display:block!important;text-align:left!important;padding:20px 16px 40px!important;max-width:420px;margin:0 auto;height:auto!important}
.cc h1{font:700 22px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.04em;color:var(--lit);margin:0 0 2px}
.cc .sub{color:var(--soft);font-size:12px;margin:0 0 16px}
.cc section{border:1px solid var(--line);border-radius:10px;padding:12px;margin:0 0 12px}
.cc h2{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--soft);margin:0 0 8px;font-weight:600}
.cc .num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
.cc .big{font-size:20px;color:var(--lit)}
.cc .rel{color:var(--amber)}
.cc label{display:block;font-size:12px;color:var(--soft);margin:8px 0 4px}
.cc input,.cc select{width:100%;box-sizing:border-box;background:#0f1712;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px;font:16px ui-monospace,Menlo,monospace}
.cc .row{display:flex;gap:8px}.cc .row>*{flex:1}
.cc button{font:600 15px system-ui,sans-serif;border-radius:8px;padding:12px;border:1px solid var(--lit);background:var(--lit);color:#04140a;width:100%;margin-top:10px;cursor:pointer;transition:transform .08s ease,filter .15s ease}
.cc button:hover{filter:brightness(1.08)}.cc button:active{transform:scale(.98)}
.cc button:focus-visible,.cc input:focus-visible,.cc select:focus-visible{outline:2px solid var(--lit);outline-offset:2px}
.cc button.ghost{background:transparent;color:var(--lit)}
.cc button.secondary{background:transparent;color:var(--amber);border-color:#5a4220;font-weight:500}
.cc button.link{background:none;border:none;color:var(--soft);padding:6px 0;width:auto;text-decoration:underline;margin:0}
.cc input:disabled,.cc select:disabled{opacity:.6;cursor:not-allowed;border-style:dashed}
.cc button.link:hover{color:var(--lit)}
.cc button:disabled{opacity:1;background:transparent;color:#4fae7c;border-color:var(--line);cursor:not-allowed}
.cc .log{list-style:none;margin:0;padding:0;font:12px/1.5 ui-monospace,Menlo,monospace;max-height:220px;overflow:auto}
.cc .log li{border-top:1px solid var(--line);padding:4px 0;display:flex;gap:8px}.cc .log time{color:var(--dim);flex:none}
.cc .safety{font-size:12px;color:var(--soft);line-height:1.5}
.cc .msg{min-height:1.2em;font-size:13px;color:var(--amber);margin:6px 0 0}
.cc .ok{color:var(--lit)}
`;

type Handlers = { onPaired: () => void; onUnpaired: () => void };

export function mountPhonePage(h: Handlers): { update: (v: ViewInput) => void } {
  const root = document.getElementById('app');
  if (!root) return { update: () => {} };
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  root.classList.add('cc');

  let mode: 'pair' | 'main' | null = null;
  let last: ViewInput | null = null;
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const say = (t: string, ok = false) => {
    const m = $('msg');
    if (m) {
      m.textContent = t;
      m.className = ok ? 'msg ok' : 'msg';
    }
  };

  const drawPair = () => {
    mode = 'pair';
    root.innerHTML = `<h1>CLOSE CALL</h1><p class="sub">a stop that fires only on the candle close</p>
      <section><h2>Pair with your server</h2><form id="pair">
      <label for="code">6-digit code your server printed</label>
      <input id="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" />
      <button type="submit">Pair</button><p id="msg" class="msg" role="status"></p></form>
      <p class="safety">Backend: <span class="num">${esc(BACKEND_ORIGIN)}</span> (fixed at build time). Your API key stays on the machine that runs the server.</p></section>
      ${safety()}`;
    const form = $<HTMLFormElement>('pair')!;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const code = $<HTMLInputElement>('code')!.value.trim();
      try {
        const r = await api.pair(code);
        if (r.token) {
          drawMain();
          h.onPaired();
        } else say(r.error === 'rate-limited' ? 'Too many tries — wait a minute.' : r.error === 'expired' ? 'Code expired — get a new one from the server.' : 'Wrong code.');
      } catch {
        say(`Can't reach ${BACKEND_ORIGIN}. Is the server running?`);
      }
    };
  };

  const safety = () => `<section class="safety"><h2>Safety</h2>Binance USDⓈ-M Futures <b>testnet</b> only · every close is <b>reduce-only</b> ·
    a wider <b>disaster stop</b> sits on Binance itself, there in case the server, the phone or the glasses die · no custody, your key stays
    on the machine that runs the server · not financial advice. Your line decides at the close; the disaster stop catches the disaster.</section>`;

  const drawMain = () => {
    mode = 'main';
    root.innerHTML = `<h1>CLOSE CALL</h1><p class="sub" id="conn">connecting…</p>
      <section><h2>Now</h2><div id="now" class="num">—</div></section>
      <section><h2>Rule</h2>
        <label for="line">Line (the candle must CLOSE beyond it)</label>
        <div class="row"><input id="line" class="num" inputmode="decimal" placeholder="line" /><button id="preset" class="ghost" type="button" style="margin-top:0;flex:0 0 40%">Last 1H low/high</button></div>
        <div class="row"><div><label for="iv">Interval</label><select id="iv"><option value="1h">1H</option><option value="4h">4H</option><option value="1d">1D</option><option value="1m">1m (demo)</option></select></div>
        <div><label for="dp">Disaster stop %</label><input id="dp" class="num" inputmode="decimal" /></div></div>
        <button id="arm" type="button">Arm</button><button id="disarm" class="ghost" type="button">Disarm</button>
        <p id="msg" class="msg" role="status"></p>
      </section>
      <section><h2>Fallback</h2><button id="skip" class="secondary" type="button">Fallback: skip this close</button>
        <p class="safety">The skip lives on the glasses (one tap, temple or ring). This button is the same call, for when the glasses are away.</p></section>
      <section><h2>Log</h2><ul id="log" class="log"></ul></section>
      ${safety()}
      <button id="unpair" class="link" type="button">Unpair</button>`;
    $('arm')!.onclick = async () => {
      const line = Number($<HTMLInputElement>('line')!.value.replace(/,/g, ''));
      const disasterPct = Number($<HTMLInputElement>('dp')!.value);
      const interval = $<HTMLSelectElement>('iv')!.value;
      const body: Record<string, unknown> = { interval };
      if (line > 0) body.line = line;
      if (disasterPct > 0) body.disasterPct = disasterPct;
      say('arming…', true);
      const r = await api.arm('phone', body).catch(() => null);
      say(!r ? `Can't reach ${BACKEND_ORIGIN}` : r.ok ? (r.already ? 'Already armed.' : 'Armed. Disaster stop is on Binance.') : `Not armed: ${r.message ?? r.reason}`, !!r?.ok);
    };
    $('disarm')!.onclick = async () => {
      const r = await api.disarm('phone').catch(() => null);
      say(!r ? `Can't reach ${BACKEND_ORIGIN}` : r.ok ? 'Disarmed. No stop on the exchange.' : `Disarm failed: ${r.message ?? ''}`, !!r?.ok);
    };
    $('preset')!.onclick = () => {
      const d = last?.state?.defaultLine;
      if (d?.line) {
        $<HTMLInputElement>('line')!.value = String(d.line);
        dirty.add('line');
      }
      say(d?.line ? `${d.label}: ${fmt(d.line)}` : 'No preset yet (needs an open position).', !!d?.line);
    };
    $('skip')!.onclick = async () => {
      const r = await api.veto('phone', last?.frame?.phase?.barOpenTime).catch(() => null);
      say(r?.ok ? 'Skip set for this close.' : `Skip refused: ${r?.reason ?? 'no server'}`, !!r?.ok);
    };
    $('unpair')!.onclick = () => {
      setToken(null);
      h.onUnpaired();
      drawPair();
    };
    for (const id of ['line', 'iv', 'dp']) $(id)!.addEventListener('input', () => dirty.add(id));
    dirty.clear();
  };

  const dirty = new Set<string>();
  const update = (v: ViewInput) => {
    last = v;
    if (!v.paired) {
      if (mode !== 'pair') drawPair();
      return;
    }
    if (mode !== 'main') drawMain();
    const s = v.state;
    $('conn')!.textContent = v.connected ? `paired · ${BACKEND_ORIGIN} · testnet` : `reconnecting to ${BACKEND_ORIGIN}…`;
    if (!s) {
      for (const id of ['arm', 'disarm', 'skip']) $<HTMLButtonElement>(id)!.disabled = true; // nothing to act on until the first state
      $('now')!.textContent = v.connected ? 'waiting for the first state from your server…' : 'no data: is your Close Call server running?';
      return;
    }
    // Armed: the form mirrors the live rule and is locked (disarm to change it). Not armed: follow the server until the
    // user edits a field — never overwrite what they are typing.
    const lineEl = $<HTMLInputElement>('line')!;
    const ivEl = $<HTMLSelectElement>('iv')!;
    const dpEl = $<HTMLInputElement>('dp')!;
    const armed = !!s.rule;
    for (const el of [lineEl, ivEl, dpEl, $<HTMLButtonElement>('preset')!]) el.disabled = armed;
    if (armed) {
      lineEl.value = String(s.rule.line);
      ivEl.value = s.rule.interval;
      dirty.clear();
    } else {
      if (!dirty.has('iv')) ivEl.value = s.prefs?.interval ?? '1h';
      if (!dirty.has('dp')) dpEl.value = String(s.prefs?.disasterPct ?? '');
      if (!dirty.has('line') && s.defaultLine?.line) lineEl.value = String(s.defaultLine.line);
    }
    const f = v.frame ?? s.frame ?? {};
    const p = s.position;
    const r = s.rule;
    const ph = f.phase;
    const rows: string[] = [];
    rows.push(p?.amt ? `<div class="big">${esc(s.symbol)} ${p.amt > 0 ? 'LONG' : 'SHORT'} ${esc(Math.abs(p.amt))}</div><div>entry ${fmt(p.entry)} · mark ${fmt(p.mark)} · uPnL ${pnl(p.uPnl)}</div>` : `<div class="big">No position</div><div>open one on Binance Futures testnet</div>`);
    if (r) rows.push(`<div>Armed · ${esc(r.label)} ${r.side === 'LONG' ? '&lt;' : '&gt;'} ${fmt(r.line)} · disaster stop ${fmt(r.stopPrice)} on Binance</div>`);
    if (r && ph && (ph.kind === 'countdown' || ph.kind === 'grace')) rows.push(`<div>closes in ${mmss(ph.kind === 'grace' ? 0 : ph.secsLeft)} · ${f.relation ? `<span class="rel">${fmt(f.price)} ${esc(f.relation)} ${fmt(r.line)}</span>` : 'price stale'}</div>`);
    $('now')!.innerHTML = rows.join('');
    $<HTMLButtonElement>('arm')!.disabled = !!r || !p?.amt;
    $<HTMLButtonElement>('disarm')!.disabled = !r;
    $<HTMLButtonElement>('skip')!.disabled = !(r && ph && (ph.kind === 'countdown' || ph.kind === 'grace'));
    $('log')!.innerHTML = (s.log ?? [])
      .slice(-12)
      .reverse()
      .map((e: any) => `<li><time class="num">${new Date(e.at).toLocaleTimeString([], { hour12: false })}</time><span>${esc(e.text)}</span></li>`)
      .join('');
  };

  if (getToken()) drawMain();
  else drawPair();
  return { update };
}
