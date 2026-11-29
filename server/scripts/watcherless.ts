import { EventEmitter } from 'node:events';
import type { Interval } from '../src/engine.js';
import type { Tick } from '../src/klines.js';

/** A no-op kline watcher for scripts that exercise arm/disarm only (no bar decisions). */
export class FakeWatcherless extends EventEmitter {
  lastTick: Tick | null = null;
  wsState = 'disabled';
  fallbacks = 0;
  constructor(readonly symbol: string, readonly interval: Interval) {
    super();
  }
  start() {}
  stop() {}
}
