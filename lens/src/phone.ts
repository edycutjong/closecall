/**
 * Phone-side page (the plugin WebView on the phone): pairing for P1a. Line / interval / disaster distance, the Arm
 * button and the labelled fallback veto are added with the screens.
 */
import { api, BACKEND_ORIGIN, getToken } from './backend';

export function mountPhonePage(onPaired: () => void): void {
  const root = document.getElementById('app');
  if (!root) return;
  const draw = () => {
    if (getToken()) {
      root.innerHTML = `<div><b>Close Call</b><p>Paired with ${BACKEND_ORIGIN}</p><p>Binance Futures <b>testnet</b> only · reduce-only · disaster stop on the exchange · not financial advice · no custody</p></div>`;
      return;
    }
    root.innerHTML = `<form id="pair"><b>Close Call</b><p>Enter the 6-digit code your server printed.</p>
      <input id="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" aria-label="pairing code" />
      <button type="submit">Pair</button><p id="msg" role="status"></p>
      <p>Backend: ${BACKEND_ORIGIN} (fixed at build time)</p></form>`;
    const form = document.getElementById('pair') as HTMLFormElement;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const code = (document.getElementById('code') as HTMLInputElement).value.trim();
      const msg = document.getElementById('msg')!;
      try {
        const r = await api.pair(code);
        if (r.token) {
          draw();
          onPaired();
        } else msg.textContent = r.error === 'rate-limited' ? 'Too many tries — wait a minute.' : r.error === 'expired' ? 'Code expired — get a new one from the server.' : 'Wrong code.';
      } catch {
        msg.textContent = `Can't reach ${BACKEND_ORIGIN}. Is the server running?`;
      }
    };
  };
  draw();
}
