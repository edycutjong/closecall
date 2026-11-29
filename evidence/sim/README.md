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
| p1b-08 / 09 | bar 1 countdown, framebuffers read 0:17 and 0:08 (the file names carry the driver's target seconds, 0-15 / 0-07), price BELOW the line, draining bar |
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

`p1b-fb-lines.json` lists the lit text bands per frame (`scripts/fb-lines.py`). Every glasses card in this P1b run renders as exactly 3 lines with no wrap,
and the widest line ends at x = 500 of 564. Menu-overlay frames and p1b-20 are excepted.

Not shown here: the menu-gesture guard (a veto tap followed within 500 ms by the menu). The simulator's `context_menu` action opens
the menu without a leading click, so this run cannot reproduce that case. The guard is unit-tested (`lens/src/screens.test.ts`) and
untested on hardware. The simulator also does not enforce the `app.json` network whitelist: a no-cors fetch to a non-whitelisted
origin returned an opaque response (lens console, `whitelist-probe`).

## P1c: every screen at its longest content (render harness, fixtures — not results)

`p1c-01 … p1c-30` are the glasses framebuffer (`/api/screenshot/glasses`) of **every** card the lens can draw, at the longest realistic
content: 6-digit BTC prices with a decimal (`109,999.9`), a 5-decimal quantity (`0.12345`), the `1m DEMO` label, a 4-digit negative uPnL.
Driver: `server/scripts/sim-states.ts`. It starts a **stage backend** on :8787 that speaks the lens's wire protocol and pushes scripted
states, then drives the unmodified lens in the simulator. It places **no orders**: the numbers are fixtures to test layout, not fills,
and the countdown fixtures use 14 s and 6 s on the 20 s DEMO window. The real cycle with real testnet fills is `p1b-*` (above) and
`evidence/fires/`. The exact text of each frame is in `p1c-states-<ts>.json`; the lit text bands per frame are in `p1c-fb-lines.json`
(`scripts/fb-lines.py`, measured on the pixels). The driver gives each scenario up to 2 pushes (a countdown pushed into a lens busy with a WebView capture can read as a silent link); every kept frame is the one the lens reported for that scenario. The `connecting` hint after 8 s and the phone's no-data line are unit-tested, not rendered.

Result: 30 frames. The screen id of each comes from the lens's own console line, so it says which card the lens chose; the pixels
were then measured separately. 28 frames render as exactly 3 text lines, 2 as 2 (`connecting` and `reading` have an empty line 3 by
design). The widest line ends at x = 500 of 564. No wrap, no firmware scroll. Glyphs are printable ASCII plus the two firmware bar
glyphs (`━` `─`). `p1c-30` is a countdown whose frames stopped for 4.5 s: the lens shows `Offline` instead of a frozen clock.
`p1c-01` is the pairing card on a first launch with no pairing; the stage backend also answered 401 to a stored token, but the run does
not assert that path (it is covered by code at `main.ts` and not shown here).
Phone page (WebView): `p1c-phone-connecting` (socket open, no state yet; Arm and Disarm are disabled in the current code, this frame predates that check), `-armed` (form locked, Arm disabled, signed uPnL),
`-countdown`, `-offline`. They were taken last, because the WebView capture stalls the lens for a moment.

Not covered: the stage backend cannot prove a `Closed` card is a real close. That is what `p1b-18` and `evidence/fires/` are for.

Reading the frames: the simulator's framebuffer PNGs are RGBA with a constant green RGB and the glyphs in the alpha channel. A viewer
that ignores alpha shows a solid green rectangle; on any normal viewer (browser, GitHub) the text shows. `fb-lines.py` measures alpha.
