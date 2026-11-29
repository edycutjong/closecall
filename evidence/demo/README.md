# Demo-video take, 29 Nov 2026, 06:22–06:25 UTC

One continuous Close Call session recorded for the demo video by [`server/scripts/demo-take.ts`](../../server/scripts/demo-take.ts):
the Even Hub simulator 0.9.5, with every glasses gesture sent through its automation API (the touchpad gestures a wearer makes),
against Binance USDⓈ-M Futures **testnet**, on the 1m demo interval. The script set the staged line and the 1m interval through the
backend's `/api/prefs` (the phone page's Arm button sends the same line and interval to `/api/arm`) and paired its own driver token. The prefilled line 59,311.4 is the low of the last closed testnet 1H bar
(05:00 UTC): [`prefill-1h-bar.json`](prefill-1h-bar.json). The replay chart's candles: [`replay-bars-2026-11-27.json`](replay-bars-2026-11-27.json)
(open/high/low/close from testnet; low and close equal the rows of `../wedge-replay-btcusdt-1h-500bars.json`). No G2 hardware. **The breach is staged:** the line was set 150 USDT above the
mark (59,616 vs 59,466) so the 1m close lands below it on camera.

Run record: [`take-2026-11-29T06-22-56-967Z.json`](take-2026-11-29T06-22-56-967Z.json) (timeline, gestures sent, the server's
event log, the order evidence files this run created, and the time of every distinct glasses framebuffer: 62 distinct frames
from 2,166 samples, largest gap between samples 87 ms).

| Frame | UTC | Relative to the bar close | What happened |
|---|---|---|---|
| [`01-bar1-countdown-0-15.png`](frames/01-bar1-countdown-0-15.png) | 06:23:45.200 | bar 1 −14.80 s | countdown, price below the line |
| [`02-bar1-tap-skipped.png`](frames/02-bar1-tap-skipped.png) | 06:23:49.719 | bar 1 −10.28 s | one tap (simulator click) → `skipped`; the server logged the veto at 06:23:49.625 |
| [`03-bar1-vetoed.png`](frames/03-bar1-vetoed.png) | 06:24:01.074 | bar 1 +1.07 s | 1m close 59,466.2 < 59,616 → Vetoed; no order file between the arm (06:23:06.803) and bar 2's close order, so no close order for bar 1 |
| [`04-bar2-countdown-0-00.png`](frames/04-bar2-countdown-0-00.png) | 06:25:00.226 | bar 2 +0.23 s | no input this bar |
| [`05-bar2-closing.png`](frames/05-bar2-closing.png) | 06:25:01.105 | bar 2 +1.10 s | `k.x` seen +718 ms, close decided +1,003 ms (1 s grace over), reduce-only order sent +1,189 ms |
| [`06-bar2-closed.png`](frames/06-bar2-closed.png) | 06:25:01.774 | bar 2 +1.77 s | filled 59,463.8, exchange time +1,231 ms, order 28700071443 |
| [`07-kill-armed-again.png`](frames/07-kill-armed-again.png) | 06:25:15.098 | bar 2 +15.10 s | new 0.002 BTC long, long press = armed, disaster stop 58,721.7 accepted |
| [`08-kill-offline.png`](frames/08-kill-offline.png) | 06:25:18.152 | bar 2 +18.15 s | server process group killed with SIGKILL at 06:25:18.066 → lens Offline |

After the kill, a signed `GET /fapi/v1/openAlgoOrders` at 06:25:22 (exchange `Date` header in the run record) still listed the
disaster stop (`STOP_MARKET SELL`, `closePosition true`, trigger 58,721.7, `NEW`). The script's cleanup then cancelled that stop and
closed the position (order 28700071745); position 0 and open stops 0 afterwards (`cleanup` in the run record).

Phone page stills (simulator webview captures): [`phone-01-prefill.png`](frames/phone-01-prefill.png) (line prefilled, 1H),
[`phone-02-staged.png`](frames/phone-02-staged.png) (line 59,616, 1m demo), [`phone-03-armed.png`](frames/phone-03-armed.png),
[`phone-04-offline.png`](frames/phone-04-offline.png).

Frame times are this machine's clock plus the run's measured 12 ms backend offset (`offsetMs`); the SIGKILL and read times are the run
record's own machine-clock values.

Framebuffers are the simulator's own RGBA PNGs, unmodified (lit pixels have alpha > 0; view them on a dark background).
