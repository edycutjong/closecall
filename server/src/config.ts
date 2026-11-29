import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The only hosts the order client will ever talk to. Mainnet is refused in code (see binance.ts). */
export const TESTNET_REST = 'https://testnet.binancefuture.com';
export const TESTNET_WS = 'wss://stream.binancefuture.com';

export interface Credentials {
  apiKey: string;
  apiSecret: string;
}

/**
 * Loads the user's Binance Futures TESTNET key from outside the repo.
 * Default: ~/.config/binance/testnet.env (BINANCE_TESTNET_KEY / BINANCE_TESTNET_SECRET).
 * Process env wins over the file. The key never reaches the lens, the .ehpk or git.
 */
export function loadCredentials(path = process.env.CC_ENV_FILE ?? join(homedir(), '.config', 'binance', 'testnet.env')): Credentials | null {
  const fromFile: Record<string, string> = {};
  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
      if (m && m[1] && m[2] !== undefined) fromFile[m[1]] = m[2].trim();
    }
  }
  const apiKey = process.env.BINANCE_TESTNET_KEY ?? fromFile.BINANCE_TESTNET_KEY;
  const apiSecret = process.env.BINANCE_TESTNET_SECRET ?? fromFile.BINANCE_TESTNET_SECRET;
  if (!apiKey || !apiSecret) return null;
  return { apiKey, apiSecret };
}

export const PORT = Number(process.env.PORT ?? 8787);
