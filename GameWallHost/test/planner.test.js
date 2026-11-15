'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlanner, pickWatchUrl, normalizeLink } = require('../src/planner');
const { WallCore } = require('../src/wall-core');
const { fakeDriver, fakeClock, game } = require('./helpers');

/** A wall + planner with shared settings held in a plain object. */
function makePlanner({ shared = {}, schedule = [], at = '2026-11-14T12:05:00' } = {}) {
  const driver = fakeDriver();
  const clock = fakeClock();
  const core = new WallCore(driver, { setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now });
  const notices = [];
  const env = { now: new Date(at), schedule, shared, notices, core, driver, clock };
  env.planner = createPlanner({
    shared: { get: key => env.shared[key] },
    setRuntime: runtime => { env.shared.plannerRuntime = runtime; },
    getSchedule: () => env.schedule,
    getNetworks: () => ({ networks: { ESPN: { hulu: 'https://hulu.example/espn' } }, priority: ['hulu'], services: {}, default: 'https://default.example/' }),
    wall: {
      get sessionActive() { return core.sessionActive; },
      visibleCount: () => core.visibleCount(),
      slots: () => core.plannerSlots(),
      snapshot: () => core.snapshot(),
      updateSlotGame: (slot, g) => core.updateSlotGame(slot, g),
    },
    apply: cmd => core.apply(cmd),
    notify: notice => notices.push(notice),
    now: () => env.now,
  });
  return env;
}

const noonPlan = extra => ({
  enabled: true,
  blocks: [{ id: 'noon', time: '12:00', name: 'Noon', layout: '2', slotRules: [{ type: 'auto' }, { type: 'auto' }] }],
  ...extra,
});

test('nothing happens while the wall is hidden', () => {
  const env = makePlanner({ shared: { dayPlanner: noonPlan() }, schedule: [game('g1', 'Georgia', 'Auburn')] });
  env.planner.tick();
  assert.equal(env.core.sessionActive, false);
  assert.deepEqual(env.driver.loads(), []);
  assert.equal(env.shared.plannerRuntime, undefined);
});

test('a time slot runs once when its start time has passed', () => {
  const schedule = [game('g1', 'Georgia', 'Auburn', { state: 'in' }), game('g2', 'Texas', 'Baylor')];
  const env = makePlanner({ shared: { dayPlanner: noonPlan() }, schedule });
  env.core.ensureVisible();

  env.planner.tick();
  env.clock.advance(5000);
  assert.equal(env.core.layoutName, '2');
  assert.deepEqual(env.core.wallState().slots.slice(0, 2).map(s => s.gameId), ['g1', 'g2']);
  assert.equal(env.core.wallState().slots[0].url, 'https://default.example/', 'no subscriptions: generic watch page');
  assert.equal(env.shared.plannerRuntime.activeBlock.id, 'noon');
  assert.equal(env.notices.length, 1);
  assert.equal(env.notices[0].history.before.layout, '4', 'carries the state to undo back to');

  // Later ticks the same day do nothing more: this is what a second remote opening
  // the page used to get wrong.
  const revision = env.core.revision;
  env.planner.tick();
  env.planner.tick();
  assert.equal(env.core.revision, revision);
  assert.equal(env.notices.length, 1);
});

test('subscriptions decide which service a game opens on', () => {
  const env = makePlanner({ shared: { dayPlanner: noonPlan(), subscriptions: ['hulu'] }, schedule: [game('g1', 'Georgia', 'Auburn')] });
  env.core.ensureVisible();
  env.planner.tick();
  assert.equal(env.core.wallState().slots[0].url, 'https://hulu.example/espn');
});

test('the plan is not run before its start time, and runs again the next day', () => {
  const env = makePlanner({ shared: { dayPlanner: noonPlan() }, schedule: [game('g1', 'A', 'B')], at: '2026-11-14T11:59:00' });
  env.core.ensureVisible();
  env.planner.tick();
  assert.equal(env.notices.length, 0);
  env.now = new Date('2026-11-14T12:00:30');
  env.planner.tick();
  assert.equal(env.notices.length, 1);
  env.now = new Date('2026-11-15T12:01:00');
  env.planner.tick();
  assert.equal(env.notices.length, 2);
  assert.deepEqual(Object.keys(env.shared.plannerRuntime.executed), ['noon'], "yesterday's marks are dropped");
});

test('rules: pinned team first, a named team, a pasted link, keep', () => {
  const schedule = [
    game('g1', 'Texas', 'Baylor', { state: 'in' }), game('g2', 'Georgia', 'Auburn'),
    game('g3', 'Ohio State', 'Michigan'), game('g4', 'Oregon', 'Utah'),
  ];
  const plan = {
    enabled: true,
    blocks: [{ id: 'b', time: '12:00', name: 'Mix', layout: '4', slotRules: [
      { type: 'pinned' }, { type: 'team', value: 'ohio' }, { type: 'link', value: 'stream.example.com/live', label: 'My stream' }, { type: 'keep' },
    ] }],
  };
  const env = makePlanner({ shared: { dayPlanner: plan, pinnedTeams: ['Georgia'] }, schedule });
  env.core.apply({ action: 'navigate', slot: 3, url: 'https://example.com/kept', label: 'Kept', gameId: 'g4', lastGameJson: JSON.stringify(schedule[3]) });
  env.planner.tick();
  const slots = env.core.wallState().slots;
  assert.equal(slots[0].gameId, 'g2');
  assert.equal(slots[1].gameId, 'g3');
  assert.equal(slots[2].url, 'https://stream.example.com/live');
  assert.equal(slots[2].label, 'My stream');
  assert.equal(slots[3].url, 'https://example.com/kept');
});

test('a close game in the 4th quarter holds the slate change when the policy says wait', () => {
  const live = game('g9', 'Bama', 'LSU', { state: 'in', statusDetail: '2:10 - 4th', homeScore: 21, awayScore: 20 });
  const env = makePlanner({ shared: { dayPlanner: noonPlan({ otPolicy: 'wait' }) }, schedule: [live, game('g1', 'A', 'B')] });
  env.core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/live', label: 'LSU @ Bama', gameId: 'g9', lastGameJson: JSON.stringify(live) });
  env.planner.tick();
  assert.equal(env.core.layoutName, '4');
  assert.equal(env.notices.length, 0);

  env.shared.dayPlanner = noonPlan({ otPolicy: 'cutover' });
  env.planner.tick();
  assert.equal(env.core.layoutName, '2');
});

test('activating a time slot by hand runs it now and the clock does not repeat it', () => {
  const plan = {
    enabled: true,
    blocks: [
      { id: 'noon', time: '12:00', name: 'Noon', layout: '2', slotRules: [] },
      { id: 'night', time: '19:00', name: 'Night', layout: '1', slotRules: [] },
    ],
  };
  const env = makePlanner({ shared: { dayPlanner: plan }, schedule: [game('g1', 'A', 'B')], at: '2026-11-14T13:00:00' });
  assert.equal(env.planner.activate('missing'), false);
  assert.equal(env.planner.activate('night'), true);
  assert.equal(env.core.sessionActive, true, 'activation brings the wall up');
  assert.equal(env.core.layoutName, '1');
  assert.equal(env.shared.plannerRuntime.activeBlock.manual, true);

  env.planner.tick(); // noon already passed: must not fire over the manual choice
  assert.equal(env.core.layoutName, '1');
  env.now = new Date('2026-11-14T19:00:30');
  env.planner.tick(); // night's own start: already on the wall, not re-applied
  assert.equal(env.notices.length, 1);
});

test('a finished game is replaced by the best one not already showing', () => {
  const done = game('g1', 'Texas', 'Baylor', { state: 'in', homeScore: 3, awayScore: 0 });
  const env = makePlanner({ shared: { dayPlanner: { enabled: false, blocks: [] } }, schedule: [done, game('g2', 'Georgia', 'Auburn', { state: 'in' })] });
  env.core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/g1', label: 'Baylor @ Texas', gameId: 'g1', lastGameJson: JSON.stringify(done) });

  env.schedule = [{ ...done, state: 'post', statusDetail: 'Final', homeScore: 31, awayScore: 10 }, env.schedule[1]];
  env.planner.tick();
  const slot = env.core.wallState().slots[0];
  assert.equal(slot.gameId, 'g2');
  assert.equal(env.notices[0].title, 'Game Ended — Auto-Switched');
});

test('a finished pinned game stays up when pinned games are protected', () => {
  const done = game('g1', 'Georgia', 'Auburn', { state: 'post', statusDetail: 'Final' });
  const env = makePlanner({
    shared: { dayPlanner: { enabled: false, protectPinned: true, blocks: [] }, pinnedTeams: ['georgia'] },
    schedule: [done, game('g2', 'A', 'B', { state: 'in' })],
  });
  env.core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/g1', label: 'Auburn @ Georgia', gameId: 'g1', lastGameJson: JSON.stringify(done) });
  env.planner.tick();
  assert.equal(env.core.wallState().slots[0].gameId, 'g1');
});

test('live scores on the wall are refreshed from the schedule', () => {
  const live = game('g1', 'Texas', 'Baylor', { state: 'in', homeScore: 0, awayScore: 0 });
  const env = makePlanner({ schedule: [live] });
  env.core.apply({ action: 'navigate', slot: 0, url: 'https://example.com/g1', label: 'Baylor @ Texas', gameId: 'g1', lastGameJson: JSON.stringify(live) });
  env.schedule = [{ ...live, homeScore: 14, statusDetail: '2nd' }];
  env.planner.tick();
  assert.equal(env.core.slotGame(0).homeScore, 14);
  assert.equal(env.core.wallState().slots[0].gameId, 'g1');
});

test('watch-url choice and link checking', () => {
  const networks = { networks: { ABC: { yttv: 'https://yttv/abc', hulu: 'https://hulu/abc' } }, priority: ['hulu', 'yttv'], services: { yttv: { defaultUrl: 'https://yttv/' } }, default: 'https://default/' };
  assert.equal(pickWatchUrl('ABC', ['yttv', 'hulu'], networks, 'x'), 'https://hulu/abc');
  assert.equal(pickWatchUrl('FOX', ['yttv'], networks, 'x'), 'https://yttv/');
  assert.equal(pickWatchUrl('FOX', [], networks, 'x'), 'https://default/');
  assert.equal(pickWatchUrl('ABC', [], null, 'https://fallback/'), 'https://fallback/');
  assert.equal(pickWatchUrl('Peacock', ['pk'], networks, 'x', { pk: { label: 'Peacock TV', defaultUrl: 'https://pk/' } }), 'https://pk/');
  assert.equal(normalizeLink('hulu.com/watch/1'), 'https://hulu.com/watch/1');
  assert.equal(normalizeLink('javascript:alert(1)'), null);
  assert.equal(normalizeLink('nodots'), null);
});
