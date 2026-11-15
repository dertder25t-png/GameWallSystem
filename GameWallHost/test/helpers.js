'use strict';
// Stand-ins for the Electron side, so the wall's logic runs under plain Node.

/** Records what the wall asked the screen layer to do. */
function fakeDriver() {
  const driver = {
    calls: [],
    shown: false,
    healthy: true,
    show() { driver.shown = true; },
    hide() { driver.shown = false; },
    layout(rects) { driver.rects = rects; },
    load(slot, url) { driver.calls.push(['load', slot, url]); },
    unload(slot) { driver.calls.push(['unload', slot]); },
    setMuted(slot, muted) { driver.calls.push(['mute', slot, muted]); },
    setVolume(slot, volume) { driver.calls.push(['volume', slot, volume]); },
    probe() { return Promise.resolve(driver.healthy); },
    displays() { return [{ index: 0, name: 'Laptop', width: 1920, height: 1080 }, { index: 1, name: 'TV', width: 3840, height: 2160 }]; },
    primaryIndex() { return 0; },
    moveToMonitor() { return true; },
    status(text) { driver.lastStatus = text; },
    identify(text) { driver.identified = text; },
    loads() { return driver.calls.filter(c => c[0] === 'load').map(c => c[1]); },
  };
  return driver;
}

/** A clock and timers the test moves forward by hand. */
function fakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) { const id = nextId++; timers.set(id, { at: now + Math.max(0, ms), fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
    },
  };
}

const game = (id, home, away, extra = {}) => ({
  id, homeTeam: home, awayTeam: away, state: 'pre', statusDetail: '', network: 'ESPN',
  watchUrl: `https://example.com/watch/${id}`, ...extra,
});

module.exports = { fakeDriver, fakeClock, game };
