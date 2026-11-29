# Close Call: judge guide

**Claim:** a stop that waits for the candle close, not the wick. Even G2 shows a countdown and a one-tap veto; at the close a server sends a reduce-only close on Binance USDⓈ-M Futures **testnet**, with an exchange-held disaster stop underneath.

The same guide as a page, with the receipt on a real time axis: https://closecall.edycu.dev/judge/

## The 30-second path (no setup, no keys)

1. **Watch the run (2:54):** https://youtu.be/wTgOq2-RvEU. One continuous live session, simulator + Binance testnet, 1m demo interval, staged breach (all labelled on screen).
2. **Open the run record behind that video:** [`evidence/demo/take-2026-11-29T06-22-56-967Z.json`](evidence/demo/take-2026-11-29T06-22-56-967Z.json), with its framebuffers in [`evidence/demo/`](evidence/demo/README.md).
3. **Walk an earlier full cycle frame by frame:** [`evidence/sim/README.md`](evidence/sim/README.md).
4. **Landing page + deck:** https://closecall.edycu.dev (deck at [/deck/](https://closecall.edycu.dev/deck/)).

## Receipt (real testnet run, 29 Nov 2026, 06:22–06:25 UTC)

| Step | Result |
|---|---|
| Veto bar | one tap → `VETOED`, no close order sent |
| Close bar, no tap | `k.x` at +718 ms → close decided +1,003 ms (after the 1 s grace) → reduce-only order sent +1,189 ms → filled 59,463.8 at +1,231 ms exchange time (order `28700071443`) |
| Server SIGKILLed while armed | a signed `GET /fapi/v1/openAlgoOrders` still listed the disaster stop |
| Provider cost | $0 (Binance Futures testnet) |

Across the repo: 149 server + 45 lens Vitest tests; an evidence gate over every order file (103 pass, 7 legacy, 0 fail); `k.x` p50 408 ms after the boundary (13 bars); reduce-only send → response p50 689 ms (7 real fires). Sources and `n` per row: [`evidence/BENCH.md`](evidence/BENCH.md).

## Reproduce (the real path, your own testnet key)

```bash
git clone https://github.com/edycutjong/closecall.git && cd closecall
npm run install:all
# key in ~/.config/binance/testnet.env (BINANCE_TESTNET_KEY / BINANCE_TESTNET_SECRET)
npm run server        # terminal 1: prints a pairing code
npm run lens          # terminal 2: http://localhost:5173 → set line, pick "1m (demo)", Arm
```

There is no offline or mock mode on this path: it places real **testnet** orders. The test suites (`npm test`, `npm --prefix lens test`) run with no credentials; that is CI, not the product.

## Honest limits (top 3 of the README's 10)

1. **Simulator only:** no Even G2 hardware was available.
2. **Testnet only:** testnet wicks are likely more frequent than mainnet's.
3. **The disaster stop is a normal price stop** and can fire on a deep wick; Close Call never claims "wick-proof".

Repo: https://github.com/edycutjong/closecall · Video: https://youtu.be/wTgOq2-RvEU · Site: https://closecall.edycu.dev
