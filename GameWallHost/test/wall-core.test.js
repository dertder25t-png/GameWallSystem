'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { WallCore, isPlayableUrl, STAGGER_MS } = require('../src/wall-core');
const { sanitizeCustomRects, canonicalName, rectsFor } = require('../src/layouts');
const { RecoveryBackoff } = require('../src/backoff');
const { fakeDriver, fakeClock } = require('./helpers');

function makeWall() {
  const driver = fakeDriver();
  const clock = fakeClock();
  const published = [];
  const core = new WallCore(driver, {
    publish: m => published.push(m), setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    deviceName: 'Test wall',
  });
  return { driver, clock, published, core };
}

test('only web addresses are playable', () => {
  assert.equal(isPlayableUrl('https://www.hulu.com/live'), true);
  assert.equal(isPlayableUrl('http://localhost:5050/panel.html?gameId=1'), true);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'about:blank', '', null, 42])
    assert.equal(isPlayableUrl(bad), false, String(bad));
});

test('layout names and custom rects are made safe', () => {
  assert.equal(canonicalName('8up'), '8');
  assert.equal(canonicalName('featured5'), 'featured');
  assert.equal(canonicalName('nonsense'), '4');
  assert.equal(rectsFor('pip').length, 2);
  const rects = sanitizeCustomRects([{ x: 0.5, y: 0.5, width: 1e308, height: 9 }, null, { x: NaN, y: -3, width: 0.2, height: 0.2 },
    ...Array.from({ length: 10 }, () => ({ x: 0, y: 0, width: 1, height: 1 }))]);
  assert.equal(rects.length, 8);
  assert.deepEqual(rects[0], { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  assert.deepEqual(rects[1], { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(rects[2], { x: 0, y: 0, width: 0.2, height: 0.2 });
});

test('a remote asking what is showing does not change the wall', () => {
  const { core, driver, clock } = makeWall();
  const before = JSON.stringify(core.wallState());
  core.apply({ action: 'wallState' });
  core.apply({ action: 'displays' });
  clock.advance(1000);
  assert.equal(JSON.stringify(core.wallState()), before);
  assert.equal(driver.shown, false);
  assert.equal(core.sessionActive, false);
  assert.deepEqual(driver.calls, []);
});

test('navigate shows the wall, loads the stream and remembers it', () => {
  const { core, driver, clock, published } = makeWall();
  core.apply({ action: 'navigate', slot: 1, url: 'https://example.com/a', label: 'A @ B', network: 'ESPN', gameId: 'g1', lastGameJson: '{"id":"g1"}' });
  assert.equal(driver.shown, true);
  assert.equal(core.sessionActive, true);
  assert.deepEqual(driver.loads(), [1]);
  const slot = core.wallState().slots[1];
  assert.equal(slot.url, 'https://example.com/a');
  assert.equal(slot.lastLabel, 'A @ B');
  assert.equal(core.slotGame(1).id, 'g1');
  assert.equal('manuallyAssigned' in slot, false, 'internal flag is not published');
  clock.advance(100);
  assert.equal(published.filter(m => m.type === 'wallState').length, 1);
});

test('a link that is not a web address is refused', () => {
  const { core, driver } = makeWall();
  core.apply({ action: 'navigate', slot: 0, url: 'file:///etc/passwd' });
  assert.deepEqual(driver.loads(), []);
  assert.equal(core.wallState().slots[0].url, null);
  assert.match(driver.lastStatus, /isn't a web address/);
});

test('several streams start one after another, not all at once', () => {
  const { core, driver, clock } = makeWall();
  core.apply({ action: 'layout', layout: '8' });
  for (let i = 0; i < 4; i++) core.apply({ action: 'navigate', slot: i, url: `https://example.com/${i}` });
  assert.deepEqual(driver.loads(), [0], 'only the first starts immediately');
  clock.advance(STAGGER_MS);
  assert.deepEqual(driver.loads(), [0, 1]);
  clock.advance(STAGGER_MS * 2);
  assert.deepEqual(driver.loads(), [0, 1, 2, 3]);
});

test('a burst of commands becomes one state message', () => {
  const { core, clock, published } = makeWall();
  core.apply({ action: 'layout', layout: '8' });
  for (let i = 0; i < 8; i++) core.apply({ action: 'mute', slot: i, muted: true });
  clock.advance(100);
  assert.equal(published.filter(m => m.type === 'wallState').length, 1);
  assert.equal(published.at(-1).slots.every(s => s.muted), true);
});

test('screens outside the layout are shut down and come back when shown again', () => {
  const { core, driver, clock } = makeWall();
  core.apply({ action: 'layout', layout: '4' });
  for (let i = 0; i < 4; i++) core.apply({ action: 'navigate', slot: i, url: `https://example.com/${i}` });
  clock.advance(5000);
  driver.calls.length = 0;

  core.apply({ action: 'layout', layout: '2' });
  assert.deepEqual(driver.calls.filter(c => c[0] === 'unload').map(c => c[1]), [2, 3]);
  assert.equal(core.wallState().slots[3].url, 'https://example.com/3', 'still remembered');

  driver.calls.length = 0;
  core.apply({ action: 'layout', layout: '4' });
  clock.advance(5000);
  assert.deepEqual(driver.loads(), [2, 3]);
});

test('a stream sent to a hidden screen waits until the layout shows it', () => {
  const { core, driver, clock } = makeWall();
  core.apply({ action: 'layout', layout: '2' });
  core.apply({ action: 'navigate', slot: 5, url: 'https://example.com/5' });
  clock.advance(3000);
  assert.deepEqual(driver.loads(), []);
  core.apply({ action: 'layout', layout: '8' });
  assert.deepEqual(driver.loads(), [5]);
});

test('close keeps what the screen last showed; clear forgets it', () => {
  const { core } = makeWall();
  core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/a', label: 'A', lastGameJson: '{"id":"g"}' });
  core.apply({ action: 'close', slot: 0 });
  let slot = core.wallState().slots[0];
  assert.equal(slot.url, null);
  assert.equal(slot.lastUrl, 'https://example.com/a');
  core.apply({ action: 'clear', slot: 0 });
  slot = core.wallState().slots[0];
  assert.equal(slot.lastUrl, null);
  assert.equal(slot.lastGameJson, null);
});

test('end session clears every screen and hides the wall', () => {
  const { core, driver } = makeWall();
  core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/a' });
  core.apply({ action: 'endSession' });
  assert.equal(driver.shown, false);
  assert.equal(core.sessionActive, false);
  assert.equal(core.wallState().slots[0].url, null);
});

test('custom layouts are sanitized and reported back', () => {
  const { core } = makeWall();
  core.apply({ action: 'layout', layout: 'custom', rects: [{ x: 0, y: 0, width: 2, height: 1 }, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }] });
  const state = core.wallState();
  assert.equal(state.layout, 'custom');
  assert.deepEqual(state.customRects[0], { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(core.visibleCount(), 2);
});

test('undo snapshot restores layout and screens, refusing bad links', () => {
  const { core, clock } = makeWall();
  core.apply({ action: 'restoreSnapshot', snapshot: {
    layout: '2',
    slots: [
      { url: 'https://example.com/a', label: 'A', muted: true, volume: 0.4, lastUrl: 'https://example.com/a', lastGame: { id: 'g1' } },
      { url: 'javascript:alert(1)', label: 'Bad' },
    ],
  } });
  clock.advance(3000);
  const state = core.wallState();
  assert.equal(state.layout, '2');
  assert.equal(state.slots[0].url, 'https://example.com/a');
  assert.equal(state.slots[0].muted, true);
  assert.equal(state.slots[0].volume, 0.4);
  assert.equal(core.slotGame(0).id, 'g1');
  assert.equal(state.slots[1].url, null);
});

test('the snapshot for Undo matches what the remote expects', () => {
  const { core } = makeWall();
  core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/a', label: 'A', lastGameJson: '{"id":"g1","homeTeam":"H"}' });
  const snap = core.snapshot();
  assert.equal(snap.layout, '4');
  assert.equal(snap.slots.length, 8);
  assert.equal(snap.slots[0].lastGame.homeTeam, 'H');
  // ...and can be fed straight back.
  core.apply({ action: 'closeAll' });
  core.apply({ action: 'restoreSnapshot', snapshot: snap });
  assert.equal(core.wallState().slots[0].url, 'https://example.com/a');
});

test('a hung screen is marked stalled, then reloaded, with backoff', async () => {
  const { core, driver, clock } = makeWall();
  core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/a' });
  driver.healthy = false;
  await core.watchdog();
  assert.equal(core.wallState().slots[0].health, 'ok');
  await core.watchdog();
  assert.equal(core.wallState().slots[0].health, 'stalled');
  await core.watchdog();
  clock.advance(2000);
  await core.watchdog(); // 4th failure: reload
  assert.equal(core.wallState().slots[0].health, 'recovered');
  assert.equal(driver.loads().length, 2);

  // Still failing straight away: the next reload has to wait.
  for (let i = 0; i < 4; i++) await core.watchdog();
  assert.equal(driver.loads().length, 2, 'no immediate second reload');
  assert.equal(core.wallState().slots[0].health, 'stalled');
});

test('after a GPU crash screens come back one at a time; repeated crashes shed load', () => {
  const { core, driver, clock } = makeWall();
  core.apply({ action: 'layout', layout: '4' });
  for (let i = 0; i < 4; i++) core.apply({ action: 'navigate', slot: i, url: `https://example.com/${i}` });
  clock.advance(10_000);
  driver.calls.length = 0;

  core.onGpuCrash();
  clock.advance(3000);
  assert.deepEqual(driver.loads(), [], 'waits for the driver to settle');
  clock.advance(1500);
  assert.deepEqual(driver.loads(), [0]);
  clock.advance(10_000);
  assert.deepEqual(driver.loads(), [0, 1, 2, 3]);

  clock.advance(60_000);
  core.onGpuCrash();
  clock.advance(60_000);
  driver.calls.length = 0;
  core.onGpuCrash(); // third within 10 minutes
  clock.advance(60_000);
  assert.deepEqual(driver.loads(), [0, 1], 'only two screens are brought back');
  assert.equal(core.wallState().slots[2].health, 'stalled');
  assert.equal(core.wallState().slots[3].health, 'stalled');

  // Reloading one from a remote lifts the hold.
  driver.calls.length = 0;
  core.apply({ action: 'navigate', slot: 3, url: 'https://example.com/3' });
  clock.advance(2000);
  assert.deepEqual(driver.loads(), [3]);
});

test('unplugging the wall monitor moves the wall back to the main screen', () => {
  const { core, driver, published, clock } = makeWall();
  core.apply({ action: 'monitor', monitor: 1 });
  assert.equal(core.wallState().activeMonitor, 1);
  driver.displays = () => [{ index: 0, name: 'Laptop', width: 1920, height: 1080 }];
  core.onDisplaysChanged();
  clock.advance(100);
  assert.equal(core.wallState().activeMonitor, 0);
  assert.equal(published.filter(m => m.type === 'displays').at(-1).selectedIndex, 0);
});

test('reload backoff: immediate, then 10 s, 20 s ... and resets after staying healthy', () => {
  const b = new RecoveryBackoff();
  assert.equal(b.tryRecover(0), true);
  assert.equal(b.tryRecover(5_000), false);
  assert.equal(b.tryRecover(10_000), true);
  assert.equal(b.tryRecover(25_000), false);
  assert.equal(b.tryRecover(30_000), true);
  b.reportHealthy(40_000);
  b.reportHealthy(40_000 + 5 * 60_000);
  assert.equal(b.streak, 0);
});
