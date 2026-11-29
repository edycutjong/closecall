# Simulator evidence: a full cycle on Binance Futures testnet (P1b)

This run used Even Hub simulator 0.9.5. It was driven only through the simulator's automation API (`POST /api/input`), which sends the
same touchpad gestures a wearer makes. It ran against the real backend and Binance USDⓈ-M Futures **testnet**, on **1m DEMO** bars.
The breach is **STAGED**: the line was set 150 USDT above the mark, so the 1m close lands below a long's line.
Driver: `server/scripts/sim-cycle.ts`. The simulator's automation API cannot type into the WebView, so the lens redeemed the server's
single-use code through the same `/api/pair` call via the dev `?pair=<code>` URL; the phone pairing form itself is not shown. Run record: `p1b-cycle-2026-11-29T01-49-03-063Z.json` (timeline, lens console, server log).

| Frame | What happened |
|---|---|
| p1b-01 | POSITION card (positionRisk: entry, mark, uPnL; `1m DEMO` on the arm hint) |
| p1b-02 | long press → ARMED (disaster stop accepted on Binance) |
| p1b-03 / 04 | contextual menu: `Arm close rule`, `Disarm` |
| p1b-05 | menu Disarm → DISARMED (server result `disarmed`; the cancel responses are in `evidence/orders/`) |
| p1b-06 / 07 | menu Arm close rule → ARMED again |
| p1b-08 / 09 | bar 1 countdown at 0:15 and 0:07, price BELOW the line, draining bar |
| p1b-10 | one tap → `skipped` (veto accepted by the backend) |
| p1b-11 | bar closed → VETOED, still armed |
| p1b-12 – 15 | bar 2 countdown. The menu was opened and closed mid-countdown (13 → 14): the clock kept running and the WebSocket did not drop |
| p1b-16 | grace: 0:00, empty bar, veto still live for 1,000 ms |
| p1b-17 | CLOSING: reduce-only order being sent |
| p1b-18 | CLOSED with the testnet fill; disaster stop cancelled |
| p1b-19 | double-tap = back → NO POSITION |
| p1b-20 | double-tap on the root card → `shutDownPageContainer(1)`. Afterwards simulator 0.9.5 draws nothing in the glasses framebuffer, so no dialog frame exists |
| p1b-phone-* | the phone page (WebView): paired, armed, after the close |

Measured in this run. The automation POST, the lens and the backend share one machine clock; no G2 / R1 hardware was involved.
- Automation tap → lens click handler: 0–1 ms (5 taps).
- Lens → backend → lens WebSocket round trip: 1–4 ms.
- Tap → backend veto accepted: about 1 ms after correcting for the 14 ms clock offset (15 ms raw). This is one accepted tap (the other
  4 answered `already-vetoed`), and the offset was measured once, so the figure sits inside that error.

A real G2 adds its Bluetooth hop, which this run does not measure.

The close itself is in `evidence/fires/2026-11-29T01-51-01-753Z-76f5cb4085.json`: decided on the kline WebSocket `k.x`, with the order accepted by the exchange 283 ms
after the grace ended.

`p1b-fb-lines.json` lists the lit text bands per frame (`scripts/fb-lines.py`). Every glasses card renders as exactly 3 lines with no wrap,
and the widest line ends at x = 500 of 564. Menu-overlay frames and p1b-20 are excepted.

Not shown here: the menu-gesture guard (a veto tap followed within 500 ms by the menu). The simulator's `context_menu` action opens
the menu without a leading click, so this run cannot reproduce that case. The guard is unit-tested (`lens/src/screens.test.ts`) and
untested on hardware. The simulator also does not enforce the `app.json` network whitelist: a no-cors fetch to a non-whitelisted
origin returned an opaque response (lens console, `whitelist-probe`).
