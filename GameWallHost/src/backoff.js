'use strict';
// Decides when a failing screen may be reloaded: right away the first time, then 10 s,
// 20 s, 40 s ... up to 5 min between reloads, so a stream that can't play doesn't get
// restarted every few seconds. A screen that stays healthy for 5 minutes starts over.

const FIRST_WAIT_MS = 10_000;
const MAX_WAIT_MS = 5 * 60_000;
const HEALTHY_RESET_MS = 5 * 60_000;

class RecoveryBackoff {
  constructor() { this.reset(); }

  /** How long after the last reload the next one is allowed. */
  get currentWaitMs() {
    return this.streak === 0 ? 0 : Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (this.streak - 1));
  }

  /** Returns true, and counts the reload, if the screen may be reloaded now. */
  tryRecover(now = Date.now()) {
    this.healthySince = null;
    if (now - this.lastRecovery < this.currentWaitMs) return false;
    this.streak++;
    this.lastRecovery = now;
    return true;
  }

  reportHealthy(now = Date.now()) {
    this.healthySince ??= now;
    if (this.streak > 0 && now - this.healthySince >= HEALTHY_RESET_MS) this.streak = 0;
  }

  reportUnhealthy() { this.healthySince = null; }

  /** Something new was loaded into the screen. */
  reset() {
    this.streak = 0;
    this.healthySince = null;
    this.lastRecovery = -Infinity;
  }
}

module.exports = { RecoveryBackoff, FIRST_WAIT_MS, MAX_WAIT_MS, HEALTHY_RESET_MS };
