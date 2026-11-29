<div align="center">
  <img src="docs/assets/icon-animated.svg" alt="Close Call icon" width="144">
  <h1>Close Call ⏱️</h1>
  <p><em>A stop that waits for the candle to close, with a one-tap veto on your Even G2 glasses.</em></p>
  <img src="docs/assets/readme-hero-animated.svg" alt="Close Call — waits for the candle to close. At 0:00 the candle closes below your line: the green countdown runs out and the line turns amber." width="100%">

  <p><strong>Binance USDⓈ-M Futures TESTNET only.</strong> Reduce-only. Not financial advice. Real testnet orders, real simulator frames; no mocked demo path.</p>

  <br/>

  [![Live Demo](https://img.shields.io/badge/🚀_Live-Demo-06b6d4?style=for-the-badge)](https://closecall.edycu.dev)
  [![Pitch Deck](https://img.shields.io/badge/📊_Pitch-Deck-f59e0b?style=for-the-badge)](https://closecall.edycu.dev/deck/)
  [![Judge Guide](https://img.shields.io/badge/⚖️_Judge-Guide-3CFF8F?style=for-the-badge)](https://closecall.edycu.dev/judge/)
  [![Demo Video](https://img.shields.io/badge/🎬_Demo-Video-ef4444?style=for-the-badge)](https://youtu.be/wTgOq2-RvEU)
  [![DoraHacks BUIDL](https://img.shields.io/badge/DoraHacks-BUIDL_52550-ff7a00?style=for-the-badge)](https://dorahacks.io/build/52550)
  [![Post on X](https://img.shields.io/badge/Post-on_X-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/edycutjong/status/2127110480716276017)
  [![dev.to article](https://img.shields.io/badge/dev.to-article-0A0A0A?style=for-the-badge&logo=devdotto&logoColor=white)](https://dev.to/edycutjong/no-exchange-order-fires-on-a-candle-close-so-i-put-the-rule-on-my-glasses-ek1)
  [![Built for Even Realities Heads Up](https://img.shields.io/badge/DoraHacks-Even_Realities_Heads_Up-8b5cf6?style=for-the-badge)](https://dorahacks.io/hackathon/even-realities/detail)
  [![Architecture](https://img.shields.io/badge/🏗️_Architecture-diagram-06b6d4?style=for-the-badge)](docs/architecture.html)

  <br/>

  ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
  ![Node.js](https://img.shields.io/badge/Node.js_22+-5FA04E?style=flat&logo=node.js&logoColor=white)
  ![Vite](https://img.shields.io/badge/Vite-646CFF?style=flat&logo=vite&logoColor=white)
  ![Vitest](https://img.shields.io/badge/Vitest-6E9F18?style=flat&logo=vitest&logoColor=white)
  ![Even Hub SDK](https://img.shields.io/badge/Even_Hub_SDK_0.0.16-000000?style=flat)
  ![Binance Futures Testnet](https://img.shields.io/badge/Binance_Futures-testnet-F0B90B?style=flat&logo=binance&logoColor=black)
  [![License](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)
  [![CI](https://github.com/edycutjong/closecall/actions/workflows/ci.yml/badge.svg)](https://github.com/edycutjong/closecall/actions/workflows/ci.yml)
  [![Release](https://img.shields.io/github/v/release/edycutjong/closecall?sort=semver)](https://github.com/edycutjong/closecall/releases/latest)

</div>

---

## 📸 See it in Action

<p align="center"><img src="docs/assets/closecall-broll.gif" width="100%" alt="Even G2 simulator, Binance testnet, 1m demo bar: the countdown runs; one tap shows Vetoed, no close order; next bar with no tap, the server sends a reduce-only close and the glasses show Closed 0.002 BTC, fill 59,463.8."></p>

<sub>Real simulator framebuffers from the demo take (29 Nov 2026, 06:23–06:25 UTC, order 28700071443, fill 59,463.8), real time, cuts marked on screen, line staged 150 USDT above the price.</sub>

The animated hero above is six real framebuffers from the Even Hub simulator (the simulator's real framebuffers, tinted from #00FF00 to #3CFF8F, cropped to the text band and drawn with a soft glow and scanline overlay, nothing redrawn; the amber rim, price ladder and labels are the asset's own chrome; the display content is single-colour; 1m **DEMO** bar, line staged 150 USDT above the mark so the close lands past it): the countdown runs `0:20 → 0:13 → 0:04 → 0:00`, nobody taps, the server sends a reduce-only close and the glasses show `Closed 0.002 BTC | fill 59,200.1`. That fill is a real Binance testnet order (id `28699824914`, evidence below).

Every glasses card, rendered in the simulator at its longest content, is in [`evidence/sim/`](evidence/sim/README.md) (20 frames of the full cycle from real testnet fills, plus 30 per-state layout frames from a stage backend with scripted fixtures that place no orders, and the run record).

## 💡 The Problem & Solution

### The Problem

A price stop on the exchange is durable but it sells the **wick**. A mental rule, "if the candle closes below my line I am wrong", survives the wick but needs you at a screen at the close, which on a 1H or 4H chart is often mid-meeting or mid-commute. No Binance Futures order type triggers on a candle **close** (`workingType` is `MARK_PRICE` or `CONTRACT_PRICE` only), so that rule has no home on the exchange. A charting tool's bar-close alert can drive a bot, but the bot acts without a glance from you; Close Call puts the last minute in front of your eyes with a one-tap veto, and refuses to arm until Binance holds a disaster stop underneath.

### The Solution

Close Call holds that rule on a small backend you run yourself and puts it on your glasses.

1. You arm one rule: a line, a side, an interval (1H / 4H / 1D, or a labelled 1m demo mode).
2. In the last 60 s of each armed bar, Even G2 shows a **three-line countdown** (e.g. `1H closes 0:13` / `59,202 BELOW 59,359.6 | exits at close` / a draining bar and `tap = skip`).
3. **One tap** vetoes this bar's close (`VETOED`). The next bar decides again.
4. If you do nothing and the bar **closes** past your line (Binance kline `k.x = true`), the server sends a **reduce-only** `MARKET` close for your testnet position, 1,000 ms after the boundary so a late tap still lands.
5. Underneath, the whole time, a **disaster stop** rests on Binance itself, so a dead server, phone or pair of glasses does not leave the position unprotected.

**Two layers, stated up front:** your line decides at the close; the wider exchange-held disaster stop (default 1.5 % beyond the line, you can set up to 20 %) is an ordinary Binance price stop and **can** fire on a deep wick. Close Call never claims "wick-proof".

How much the close rule changes things on real candles (descriptive replay of 500 testnet 1H bars, [`evidence/wedge-replay-btcusdt-1h-500bars.json`](evidence/wedge-replay-btcusdt-1h-500bars.json)): a plain stop at the previous bar's low would have fired **259** times; the close rule fired **152** times; **107** (41.3 %) were wick-only breaches that closed back over the line. Caveat, verbatim from the file: *descriptive replay, not a stop-out rate and not P&L: the line re-arms every bar (a real rule holds one fixed line and ends the position once it fires) and bars are counted independently. Testnet candles: wick frequency is likely higher than on mainnet. Price basis is the raw bar low/close, not mark price.*

### Worst cases, stated plainly

| If | Then | Bounded by |
|---|---|---|
| Phone, glasses and your own network are dead at the close (our server and its Binance link still up) | the server still closes; it does not need the lens | reduce-only: it can only shrink or flatten, never open or add; testnet funds only |
| You tap by mistake | that bar's close is skipped (`VETOED`); the next bar decides again | the exchange-held disaster stop stays live under the whole rule: it bounds the loss to roughly the stop distance plus slippage (untested here: no stop fired in the evidence) |
| Backend dies while armed | the exchange-held stop still protects the position | arm is refused unless that stop was accepted (atomic arm) |
| `k.x` never arrives | REST fallback (last aggTrade before the boundary, two equal reads), else a `No close data` card with the stop left on Binance; never a guess | watcher tests (hung REST, never-agree); [`evidence/BENCH.md`](evidence/BENCH.md) |
| A wick breaches the line but the bar closes back over | the close rule does not fire: this is the product (the wider disaster stop fires only if the wick reaches it) | wedge replay above |

## 🏗️ Architecture & Tech Stack

<a href="docs/architecture.html"><img src="docs/architecture.png" alt="Close Call architecture: Even G2 glasses and lens app, a backend on your machine that decides at the candle close, Binance Futures testnet with the disaster stop" width="100%"></a>

The lens app (`lens/`) only renders frames and forwards taps. Every decision lives in the backend (`server/`): the kline watcher reads `<symbol>@kline_<interval>`, the rule engine decides at `k.x`, the order client closes the position and manages the disaster stop. The lens never holds an exchange key.

| Layer | Choice |
|---|---|
| Glasses + phone UI | Even Hub SDK `@evenrealities/even_hub_sdk` 0.0.16, Vite, TypeScript (`lens/`) |
| Backend | Node ≥ 22, TypeScript, `ws` (`server/`) |
| Exchange | Binance USDⓈ-M Futures **testnet** (`testnet.binancefuture.com`, `wss://stream.binancefuture.com`); the order client refuses any other REST host in code |
| Tests | Vitest (server and lens) |
| Tooling | `@evenrealities/evenhub-cli` 0.2.0, `@evenrealities/evenhub-simulator` 0.9.5 (pinned dev dependencies) |

## 🏆 Even Realities · Exchanges & Stocks Integration

**Track: Exchanges & Stocks. Binance APIs only** (no Telegram, no LLM, no speech).

Binance endpoints in use (all testnet): kline WebSocket `<symbol>@kline_<interval>` (`k.x` is the close signal), `GET /fapi/v2/positionRisk`, `POST|GET /fapi/v1/order` (reduce-only `MARKET` close, fill read-back), `POST /fapi/v1/algoOrder` + `GET /fapi/v1/openAlgoOrders` (the disaster stop: the classic stop endpoint is refused on testnet with `-4120`, measured, so the algo endpoint is the path in practice), `DELETE /fapi/v1/order` and `DELETE /fapi/v1/algoOrder` (cancel the stop), `GET /fapi/v1/openOrders`, `GET /fapi/v1/aggTrades` and `/fapi/v1/klines` (fallback and audit), `GET /fapi/v1/exchangeInfo`, `/fapi/v1/time`, `/fapi/v1/positionSide/dual`.

Even Hub SDK in use: text containers (three short lines, ASCII ` | ` separators, no font-size dependence), touchpad `click` (veto; the SDK sends R1 ring taps as the same click event with a different source and the lens never filters by source, so a ring tap should veto too, untested without a ring), long press (open menu / arm), double tap (back / exit dialog), `localStorage` for the pairing token, and `evenhub pack` for the `.ehpk`.

## 📊 Engineering Rigor

| Metric | Value | Where |
|---|---|---|
| Server tests (Vitest) | 149 passing | `npm --prefix server test` |
| Lens tests (Vitest) | 45 passing | `npm --prefix lens test` |
| Full simulator cycle on testnet | veto → `VETOED` → next bar no tap → `CLOSING` → `CLOSED` | [`evidence/sim/`](evidence/sim/README.md) |
| Real testnet round trips | open → stop → reduce-only close → stop gone (removed by the exchange once flat, confirmed absent) → position 0 | [`evidence/orders/`](evidence/orders), `evidence/live-cycle-*.json`, `evidence/roundtrip-*.json` |
| Kline parity, testnet vs mainnet (48 × 1H bars) | median gap 0.0134 % | [`evidence/kline-parity-btcusdt-1h.json`](evidence/kline-parity-btcusdt-1h.json) |
| `k.x` after the bar boundary (13 bars) | p50 408 ms, max 2,051 ms; 12 of 13 within 2 s | [`evidence/BENCH.md`](evidence/BENCH.md) |
| Reduce-only `MARKET` send → response (7 real fires) | p50 689 ms, max 750 ms | [`evidence/BENCH.md`](evidence/BENCH.md) |
| Evidence gate (every `evidence/orders/*.json` comes from the testnet host with an exchange id and timestamp, or an exchange error code with a Date header) | 103 pass, 7 legacy, 0 fail: `npm run evidence:gate` | `server/scripts/evidence-gate.mjs` |

Samples are small and `n` is stated per row in `BENCH.md`; the "boundary → accepted" row includes the deliberate 1,000 ms veto grace, so it is not a pure latency.

### Attacks defeated

| Control | Why it is load-bearing | Test |
|---|---|---|
| Unknown position never reads as flat; the disaster stop is removed by auto-disarm only after **two** consecutive flat position reads | a transient empty `positionRisk` must not cancel the only protection | `server/test/service.test.ts`, `server/test/binance.test.ts`, `server/test/actions.test.ts` |
| A bar decided later than 67 s after its close is `Too late to act` and never sent | nobody could veto it and the close it saw may be gone | `server/test/engine.test.ts` |
| Bad or off-grid bar ids are rejected; a veto must target the active bar | a stale tap must not skip a different bar | `server/test/engine.test.ts`, `server/test/service.test.ts` |
| Arm is atomic: refused unless the disaster stop was accepted; arm releases leftover stops | never "armed" with nothing underneath | `server/test/actions.test.ts`, `server/test/service.test.ts` |
| Single-use pairing code (5 min, ≤ 5 attempts/min), 128-bit bearer token on every REST call and the WS | the backend moves money; an open port must not obey strangers | `server/test/klines-pairing.test.ts`, `server/test/api.test.ts` |
| Mainnet is unreachable | the order client refuses non-testnet REST hosts | `server/test/binance.test.ts` |

### Honest limits (10)

1. **Simulator only.** No Even G2 / R1 hardware was available; every glasses frame here comes from the Even Hub simulator 0.9.5.
2. **Testnet only.** Candles and fills are testnet. Wick frequency there is likely higher than on mainnet (see the replay caveat).
3. **The demo uses a 1m interval mode** (same engine, 20 s countdown) so a full cycle fits on camera. It is labelled `1m DEMO` on the glasses and in the evidence. The staged breach (line set 150 USDT above the mark) is staged, and says so.
4. **No hosted backend.** The server runs where your own testnet key lives. The `.ehpk` in `release/` is a simulator build whitelisting `http://localhost:8787`; for a phone you self-host over HTTPS, set `VITE_BACKEND_ORIGIN`, repack. The simulator does not enforce the `app.json` network whitelist (probed); the Even Realities App does per its docs, untested here. The `.ehpk` needs Even Realities App 2.2.10 or later.
5. **The server listens on all interfaces** (its startup banner says so). Pairing codes and bearer tokens guard it; do not expose it. Lost phone: `curl -XPOST localhost:8787/api/pair/revoke` (localhost only) revokes every paired lens.
6. **The disaster stop is a normal price stop** and can fire on a deep wick. It is what bounds the loss from a mistaken veto or a dead backend, to roughly the stop distance plus slippage (untested here: no stop fired in the evidence).
7. **The close rule needs our server, and the countdown needs the lens awake.** It decides on testnet candles, so a production version would run the rule on the same venue as the account. The lens is a WebView inside the Even Realities App, and the Even Hub docs disagree on backgrounding (Background & Lifecycle: iOS keeps it running, Android may suspend it under memory pressure; the FAQ: suspended on background). Treat any backgrounding as a suspended lens: it shows no countdown and cannot veto; the server still closes at the close and the disaster stop stays on Binance. Untested on a phone.
8. **One symbol (BTCUSDT), one rule.** Prices on the glasses use the BTC tick (0.1); formatting precision is BTC-only.
9. **No voice.** Microphone input is unproven in the simulator, so the only action at the close is one tap (or none) and nothing that moves money depends on speech recognition; the line is set once on the phone with a smart default (your last line for that symbol and side, else the last closed 1H low/high).
10. **Menu-gesture guard is untested end to end.** The simulator's `context_menu` sends no lead-in click; the guard window (350 ms, under the 500 ms server cancel window) is unit-tested only. The simulator pairs through a dev-only `?pair=<code>` URL because its automation API cannot type into the WebView; the phone pairing form itself is not shown in the cycle frames.

Credit: four outside AI reviewers read the money path before submission; fixes such as the two-read rule and the 67 s late cap above came from that review and have tests (see the `Arch review` commits in the git log).

## 🚀 Getting Started

### Prerequisites

- Node.js ≥ 22 and npm
- A **Binance USDⓈ-M Futures testnet** API key and secret ([testnet.binancefuture.com](https://testnet.binancefuture.com), log in, then API Key). Testnet only; no mainnet key is ever read.
- An open **BTCUSDT testnet position** to protect (open a small one in the testnet web UI, or run `npm --prefix server run roundtrip`, which opens one, sets a disaster stop and closes it, to see the order path).

### Installation

```bash
git clone https://github.com/edycutjong/closecall.git && cd closecall
npm run install:all            # runs npm ci in server/ and in lens/

# 1. Your key stays outside the repo (or export the two variables instead)
mkdir -p ~/.config/binance
printf 'BINANCE_TESTNET_KEY=...\nBINANCE_TESTNET_SECRET=...\n' > ~/.config/binance/testnet.env

# 2. Backend (prints a single-use pairing code), then the lens dev server
npm run server                       # terminal 1
npm run lens                         # terminal 2: http://localhost:5173

# 3. Even Hub simulator, paired with the code from terminal 1
cd lens && node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?pair=<CODE>"
```

Then on the phone page (`http://localhost:5173` in a browser shows the same page): set the line (or press **Last 1H low/high**), pick an interval (choose **1m (demo)** to see a full cycle in a few minutes), and **Arm**. In the simulator, long press opens the menu, a click during the countdown vetoes.

Configuration: `PORT` (default 8787), `CC_ENV_FILE` (alternative key file), `CC_FORCE_REST=1` (disable the WebSocket to exercise the REST fallback), `CC_STATE_FILE`, `CC_EVIDENCE_DIR`, `CC_FIRE_EVIDENCE=0` (do not write fire evidence), `BINANCE_TESTNET_KEY` / `BINANCE_TESTNET_SECRET` (override the key file).

Pack the simulator build: `npm --prefix lens run pack` writes `release/closecall-0.1.0.ehpk`.

## 🧪 Testing & CI

```bash
npm test                  # server: 149 Vitest tests
npm --prefix lens test    # lens: 45 Vitest tests
npm run typecheck         # server tsc + lens tsc and build
npm run evidence:gate     # every committed fire/order evidence file parses and agrees
```

**Six-stage CI/CD** ([`ci.yml`](.github/workflows/ci.yml)): Quality and Security run in parallel, then Build, then E2E and Performance in parallel, then Deploy (main only).

| Stage | What runs | Gate |
|---|---|---|
| 1 · Quality | server + lens `tsc`, both Vitest suites, Node 22 and 24 on main | blocking |
| 2 · Security | gitleaks over full history; `npm audit` (runtime deps high+ blocking, dev tooling advisory); CodeQL in [`security.yml`](.github/workflows/security.yml) | blocking |
| 3 · Build | lens production bundle, `.ehpk` pack (uploaded as an artifact), evidence gate, size budget | blocking |
| 4 · E2E | Playwright ([`e2e/`](e2e/)) on desktop + mobile: landing, deck, architecture and judge pages load with no auth, no console errors, no broken assets, no horizontal overflow | blocking |
| 5 · Performance | Lighthouse CI ([`lighthouserc.json`](lighthouserc.json)) on landing, judge, deck | accessibility ≥ 0.9 blocking, rest warn |
| 6 · Deploy | `site/` to Vercel production ([closecall.edycu.dev](https://closecall.edycu.dev)), then a smoke check of every page | main only |

Also: [`release.yml`](.github/workflows/release.yml) (automatic semantic versioning from Angular commits: `fix:` → patch, `feat:` → minor, `feat!:` → major; tags the release and attaches the `.ehpk`) and grouped monthly Dependabot. Run the E2E locally: `npm --prefix e2e ci && npx --prefix e2e playwright install chromium && npm --prefix e2e test`. Judge guide: [`DEMO.md`](DEMO.md).

Live scripts (use your testnet key, place real testnet orders): `npm --prefix server run roundtrip`, `live-cycle`, `fallback-parity`, and `cd server && npx tsx scripts/sim-cycle.ts` (the full simulator cycle; needs ports 9898, 5173, 8787 free; `server/scripts/flatten.ts` is the safety net after an interrupted run).

## 📁 Project Structure

```
server/   backend: kline watcher, rule engine, order actions, Binance client, API + WS, pairing (src/), tests (test/), live scripts (scripts/)
lens/     Even Hub app: glasses screens (src/screens.ts), tap handling (src/guard.ts), phone page (src/phone.ts), app.json
docs/     architecture.html + architecture.png, assets/ (hero, icon, cards)
evidence/ real testnet orders, fires, simulator frames, benchmarks, kline parity, wedge replay
release/  closecall-0.1.0.ehpk (simulator build)
scripts/  bench, kline parity, k.x timing, wedge replay generators
```

## 🗺️ Roadmap

- [x] Close rule on real testnet klines (`k.x`), REST fallback measured and shipped
- [x] One-tap veto on Even G2 (simulator), reduce-only close, exchange-held disaster stop
- [x] Full simulator cycle on Binance testnet, evidence committed
- [ ] Run on real G2 hardware and a hosted HTTPS backend
- [ ] Mainnet-venue rule execution (same venue as the account) behind a separate review
- [ ] A second rule on the same engine (time stop)

## 📽️ Demo Materials

Landing page and pitch deck: [closecall.edycu.dev](https://closecall.edycu.dev) (deck at [/deck/](https://closecall.edycu.dev/deck/)). Demo video (2:54): https://youtu.be/wTgOq2-RvEU. It is cut from one continuous live session on 29 Nov 2026, 06:22 to 06:25 UTC (a 40 s cut between the two bars is marked on screen), in the Even Hub simulator against Binance Futures testnet, on the 1m demo interval, with the breach staged (line 150 USDT above the mark). Run record: [`evidence/demo/take-2026-11-29T06-22-56-967Z.json`](evidence/demo/take-2026-11-29T06-22-56-967Z.json). Veto bar: one tap, no close order sent. Close bar: `k.x` at +718 ms, close decided at +1,003 ms (after the 1 s grace), reduce-only order sent at +1,189 ms, filled 59,463.8 at +1,231 ms exchange time (order 28700071443). Then the server was killed with SIGKILL while armed, and a signed `GET /fapi/v1/openAlgoOrders` still listed the disaster stop; the run's cleanup cancelled it and closed the position. Recorded by [`server/scripts/demo-take.ts`](server/scripts/demo-take.ts) (glasses gestures through the simulator's automation API; the staged line and 1m interval set through the backend's `/api/prefs` (the phone page's Arm button sends the same line and interval to `/api/arm`)); the key framebuffers and phone-page stills are in [`evidence/demo/`](evidence/demo/README.md). [`evidence/sim/README.md`](evidence/sim/README.md) walks an earlier full cycle frame by frame.

## 🗓️ What existed before Nov 23

Nothing of Close Call. The first commit in this repository is dated 29 Nov 2026 06:54 UTC+7 (28 Nov 23:54 UTC); `git log` starts from a four-file kill-test script, and the lens starts from the official minimal template in `4fd7d65`. Independent timestamps: Binance's own order times in `evidence/orders/` run from 29 Nov 2026 00:30 to 06:25 UTC. Reused, not written here: the Even Hub SDK, CLI and simulator (`@evenrealities/*` npm packages), the official minimal template layout, Vite, Vitest, and the public Binance Futures testnet API. Everything under `server/`, `lens/`, `evidence/` and `docs/` was written during the hackathon.

## 📄 License

MIT, see [LICENSE](LICENSE).

## 🙏 Acknowledgments

Even Realities for the Even Hub SDK, CLI and simulator; Binance for the Futures testnet.
