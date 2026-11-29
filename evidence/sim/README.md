# Simulator evidence — full cycle on Binance Futures testnet (P1b)

Even Hub simulator 0.9.5, driven only through its automation API (`POST /api/input`: the touchpad gestures a wearer makes),
against the real backend and Binance USDⓈ-M Futures **testnet**, **1m DEMO** bars. Breach **STAGED**: the line was set 150 USDT
above the mark so the 1m close lands below a long's line. Driver: `server/scripts/sim-cycle.ts`. Run record: `p1b-cycle-2026-11-29T01-34-49-736Z.json`.

| Frame | What happened |
|---|---|
| p1b-01 | POSITION card (positionRisk: entry, mark, uPnL) |
| p1b-02 | long press → ARMED (disaster stop accepted on Binance) |
| p1b-03 / 04 | contextual menu: `Arm close rule`, `Disarm` |
| p1b-05 | menu Disarm → DISARMED (stop cancelled on the exchange) |
| p1b-06 / 07 | menu Arm close rule → ARMED again |
| p1b-08 / 09 | bar 1 countdown, price BELOW the line, draining bar |
| p1b-10 | one tap → `skipped` (veto accepted by the backend) |
| p1b-11 | bar closed → VETOED, still armed |
| p1b-12 – 15 | bar 2 countdown; menu opened and closed mid-countdown (13 → 14: the clock kept running, the WebSocket did not drop) |
| p1b-16 | grace: 0:00, empty bar, veto still live for 1,000 ms |
| p1b-17 | CLOSING: reduce-only order being sent |
| p1b-18 | CLOSED with the testnet fill; disaster stop cancelled |
| p1b-19 | double-tap = back → NO POSITION |
| p1b-20 | double-tap on the root card → `shutDownPageContainer(1)`; the simulator draws nothing in the glasses framebuffer afterwards |
| p1b-phone-* | the phone page (WebView) paired, armed, after the close |

Measured in this run (same machine clock for the automation POST, the lens and the backend; no G2 / R1 hardware):
automation tap → lens click handler 1–2 ms (5 taps); lens → backend → lens WebSocket round trip 1–10 ms; tap → backend
veto accepted 3 ms. A real G2 adds its Bluetooth hop, which this run does not measure.
The close itself: `evidence/fires/2026-11-29T01-37-01-729Z-fa595090a2.json` (k.x decision, order accepted by the exchange 263 ms after the grace ended).
`p1b-fb-lines.json`: lit text bands per frame (`scripts/fb-lines.py`) — every glasses card renders as exactly 3 lines, no wrap.
