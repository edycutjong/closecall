# Security policy

Close Call is a hackathon project that talks to **Binance USDⓈ-M Futures testnet only**. The order client refuses non-testnet REST hosts and the project never handles mainnet funds or keys.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting (Security tab → "Report a vulnerability"). Do not open a public issue for anything that exposes a key, the pairing code or the local API.

## Scope notes

- Keys live in `~/.config/binance/testnet.env`, never in the repo or the `.ehpk`.
- The local backend is meant to run on your own machine; see the README's honest limits before exposing it to a network.
