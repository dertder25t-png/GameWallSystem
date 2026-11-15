'use strict';
// Shared settings, the command socket and the cloud link, end to end over real sockets.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const { SharedStore, mergeInto } = require('../src/shared-store');
const { verifyAndParse } = require('../src/cloud-bridge');
const { CommandServer, originAllowed, ScheduleSource } = require('../src/servers');
const { AgentStore } = require('../src/store');
const { WallCore } = require('../src/wall-core');
const { Hub } = require('../src/hub');
const { fakeDriver, game } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gamewall-test-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('shared settings: the newest change per setting wins, in any order', () => {
  const a = {};
  const b = {};
  const older = { pinnedTeams: { v: ['Georgia'], t: 100 }, presets: { v: { x: 1 }, t: 300 } };
  const newer = { pinnedTeams: { v: ['Texas'], t: 200 }, presets: { v: { x: 0 }, t: 250 } };
  mergeInto(a, older); mergeInto(a, newer);
  mergeInto(b, newer); mergeInto(b, older);
  assert.deepEqual(a, b);
  assert.deepEqual(a.pinnedTeams.v, ['Texas']);
  assert.deepEqual(a.presets.v, { x: 1 });
  assert.deepEqual(mergeInto(a, { evil: { v: 1, t: 999 }, pinnedTeams: { v: 'no time' } }), [], 'unknown keys and bad entries are ignored');
});

test('shared settings survive a restart and reject oversized values', () => {
  const file = path.join(tmp(), 'shared.json');
  const store = new SharedStore(file);
  const first = store.set('dayPlanner', { enabled: true, blocks: [] });
  const second = store.set('dayPlanner', { enabled: false, blocks: [] });
  assert.ok(second.dayPlanner.t > first.dayPlanner.t, 'every change is later than the last');
  assert.equal(store.set('notAKey', 1), null);
  assert.equal(store.set('presets', { big: 'x'.repeat(200_000) }), null);
  assert.equal(new SharedStore(file).get('dayPlanner').enabled, false);
});

test('settings file keeps secrets usable without a keyring and resets cleanly', () => {
  const store = new AgentStore(tmp());
  assert.equal(store.hasIdentity, false);
  Object.assign(store.settings, {
    deviceId: 'd', commandTopic: 'c', stateTopic: 's',
    deviceSecretProtected: store.protect('secret'), signKeyProtected: store.protect('key'),
  });
  store.save();
  const again = new AgentStore(store.folder);
  assert.equal(again.hasIdentity, true);
  assert.equal(again.unprotect(again.settings.deviceSecretProtected), 'secret');
  assert.equal(again.unprotect('garbage'), null);
  assert.equal(fs.statSync(again.filePath).mode & 0o077, 0, 'only this user can read it');
  again.resetIdentity();
  assert.equal(new AgentStore(store.folder).hasIdentity, false);
});

test('relay commands: signature, freshness and replay are all checked', () => {
  const key = crypto.randomBytes(32).toString('base64');
  const sign = (c, ts, n, k = key) => ({
    c, ts, n, s: crypto.createHmac('sha256', Buffer.from(k, 'base64')).update(`${ts}.${n}.${c}`).digest('base64'),
  });
  const now = Date.now();
  const seen = new Map();
  const c = JSON.stringify({ action: 'layout', layout: '8' });

  assert.deepEqual(verifyAndParse(sign(c, now, 'n1'), key, now, seen), { action: 'layout', layout: '8' });
  assert.equal(verifyAndParse(sign(c, now, 'n1'), key, now, seen), null, 'replayed');
  assert.equal(verifyAndParse(sign(c, now - 5 * 60_000, 'n2'), key, now, seen), null, 'stale');
  assert.equal(verifyAndParse(sign(c, now, 'n3', crypto.randomBytes(32).toString('base64')), key, now, seen), null, 'wrong key');
  assert.equal(verifyAndParse({ ...sign(c, now, 'n4'), c: JSON.stringify({ action: 'closeAll' }) }, key, now, seen), null, 'tampered');
  assert.equal(verifyAndParse(sign('[1,2]', now, 'n5'), key, now, seen), null, 'not a command');
  assert.equal(verifyAndParse(null, key, now, seen), null);
});

test('only pages served by this computer may open the command socket', () => {
  assert.equal(originAllowed(undefined, 'localhost:5000'), true, 'not a browser');
  assert.equal(originAllowed('http://localhost:5050', 'localhost:5000'), true);
  assert.equal(originAllowed('http://127.0.0.1:5050', '127.0.0.1:5000'), true);
  assert.equal(originAllowed('http://192.168.1.20:5050', '192.168.1.20:5000'), true, 'Wi-Fi remote');
  assert.equal(originAllowed('https://evil.example', 'localhost:5000'), false);
  assert.equal(originAllowed('https://evil.example', '192.168.1.20:5000'), false);
});

test('schedule source keeps the last good list when the feed fails', async () => {
  let fail = false;
  const source = new ScheduleSource(async () => (fail ? { games: [], sourceOk: false, error: 'down' } : { games: [game('g1', 'A', 'B')], sourceOk: true }), 0);
  assert.equal((await source.get()).games.length, 1);
  fail = true;
  assert.equal((await source.get()).games.length, 1);
});

// ---------------------------------------------------------------- hub over real sockets

class FakeBridge extends EventEmitter {
  constructor() { super(); this.published = []; this.cloudDoc = {}; this.syncs = 0; }
  getClientNames() { return ['Caleb (phone)']; }
  publish(message) { this.published.push(message); }
  async syncShared(doc) { this.syncs++; mergeInto(this.cloudDoc, doc); return this.cloudDoc; }
}

async function makeHub(t) {
  const driver = fakeDriver();
  const core = new WallCore(driver, { deviceName: 'Test wall', hostInfo: { planner: true, shared: true } });
  const shared = new SharedStore(path.join(tmp(), 'shared.json'));
  const server = new CommandServer();
  const bridge = new FakeBridge();
  const schedule = new ScheduleSource(async () => ({ games: [game('g1', 'Georgia', 'Auburn')], sourceOk: true }));
  const hub = new Hub({ core, shared, server, bridge, schedule, networks: { default: 'https://default.example/' } });
  await server.start(0, '127.0.0.1');
  t.after(() => server.stop()); // also when an assertion fails, so the run never hangs
  return { driver, core, shared, server, bridge, hub, port: server.port };
}

function remote(port, name) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    const client = {
      socket, messages: [],
      send: command => socket.send(JSON.stringify(command)),
      last: type => client.messages.filter(m => m.type === type).at(-1),
      close: () => socket.terminate(),
    };
    socket.on('message', data => client.messages.push(JSON.parse(data.toString())));
    socket.on('open', () => { client.send({ action: 'hello', name }); resolve(client); });
    socket.on('error', reject);
  });
}

test('opening a second remote changes nothing on the wall', async t => {
  const { core, server, driver, port } = await makeHub(t);
  const phone = await remote(port, 'Phone');
  phone.send({ action: 'layout', layout: '6' });
  phone.send({ action: 'navigate', slot: 0, url: 'https://example.com/a', label: 'A' });
  await wait(150);
  const revision = core.revision;
  const calls = driver.calls.length;

  const laptop = await remote(port, 'Laptop');
  laptop.send({ action: 'displays' });
  await wait(150);

  assert.equal(core.revision, revision, 'wall state untouched');
  assert.equal(driver.calls.length, calls, 'no screen was loaded, muted or moved');
  assert.equal(laptop.last('wallState').layout, '6', 'the new remote is shown what is already there');
  assert.equal(laptop.last('wallState').slots[0].label, 'A');
  assert.deepEqual(laptop.last('wallState').clients.slice(0, 2), ['Phone', 'Laptop']);
  assert.equal(laptop.last('wallState').host.planner, true);
  assert.ok(laptop.last('shared').doc, 'and gets the shared settings');
  phone.close(); laptop.close(); server.stop();
});

test('a setting saved on one remote reaches every other remote and the cloud copy', async t => {
  const { shared, server, bridge, port } = await makeHub(t);
  const a = await remote(port, 'A');
  const b = await remote(port, 'B');
  await wait(100);

  const plan = { enabled: true, blocks: [{ id: 'noon', time: '12:00', layout: '4', slotRules: [] }] };
  a.send({ action: 'sharedSet', key: 'dayPlanner', value: plan, origin: 'tab-a' });
  a.send({ action: 'sharedSet', key: 'notAllowed', value: 1 });
  a.send({ action: 'sharedSet', key: 'plannerRuntime', value: { hacked: true } });
  await wait(100);

  const seenByB = b.last('shared');
  assert.deepEqual(seenByB.patch.dayPlanner.v, plan);
  assert.ok(Number.isFinite(seenByB.patch.dayPlanner.t));
  assert.equal(a.last('shared').origin, 'tab-a', 'the sender can tell it is its own change');
  assert.deepEqual(shared.get('dayPlanner'), plan);
  assert.equal(shared.get('plannerRuntime'), undefined, 'remotes cannot write the wall-only setting');
  assert.deepEqual(bridge.published.filter(m => m.type === 'shared').at(-1).patch.dayPlanner.v, plan, 'paired phones are told too');

  await wait(1200);
  assert.deepEqual(bridge.cloudDoc.dayPlanner.v, plan, 'saved to the cloud copy');

  // A remote that connects later gets it straight away.
  const c = await remote(port, 'C');
  await wait(100);
  assert.deepEqual(c.last('shared').doc.dayPlanner.v, plan);
  a.close(); b.close(); c.close(); server.stop();
});

test('a change made on a phone (through the relay) reaches local remotes', async t => {
  const { shared, server, bridge, port } = await makeHub(t);
  const local = await remote(port, 'Local');
  await wait(100);
  const patch = { pinnedTeams: { v: ['Georgia'], t: Date.now() } };

  // From the local network, "sharedPatch" is not accepted: only the relay sends it.
  local.send({ action: 'sharedPatch', patch: { pinnedTeams: { v: ['Hacked'], t: Date.now() + 1000 } }, viaCloud: true });
  await wait(100);
  assert.equal(shared.get('pinnedTeams'), undefined);

  bridge.emit('command', { action: 'sharedPatch', patch, viaCloud: true });
  await wait(100);
  assert.deepEqual(shared.get('pinnedTeams'), ['Georgia']);
  assert.deepEqual(local.last('shared').patch.pinnedTeams.v, ['Georgia']);
  local.close(); server.stop();
});

test('coming online merges with the cloud copy both ways', async t => {
  const { shared, server, bridge, port } = await makeHub(t);
  const local = await remote(port, 'Local');
  await wait(100);
  shared.set('presets', { mine: [] }); // changed here while offline
  bridge.cloudDoc = { pinnedTeams: { v: ['Texas'], t: Date.now() } }; // changed on a phone meanwhile
  bridge.emit('online');
  await wait(100);
  assert.deepEqual(shared.get('pinnedTeams'), ['Texas']);
  assert.deepEqual(bridge.cloudDoc.presets.v, { mine: [] });
  assert.deepEqual(local.last('shared').patch.pinnedTeams.v, ['Texas']);
  local.close(); server.stop();
});

test('activating a time slot from a remote runs it on the wall and notifies everyone', async t => {
  const { core, server, bridge, hub, port } = await makeHub(t);
  const a = await remote(port, 'A');
  const b = await remote(port, 'B');
  await hub.schedule.get();
  a.send({ action: 'sharedSet', key: 'dayPlanner', value: { enabled: false, blocks: [{ id: 'x', time: '23:59', name: 'Late', layout: '2', slotRules: [{ type: 'auto' }] }] } });
  a.send({ action: 'plannerActivate', blockId: 'x' });
  await wait(200);

  assert.equal(core.layoutName, '2');
  assert.equal(core.wallState().slots[0].gameId, 'g1');
  assert.equal(b.last('notice').title, 'Time Slot Activated');
  assert.equal(b.last('notice').history.before.layout, '4');
  assert.equal(b.messages.filter(m => m.type === 'shared' && m.patch?.plannerRuntime).at(-1).patch.plannerRuntime.v.activeBlock.id, 'x');
  assert.ok(bridge.published.some(m => m.type === 'notice'), 'phones get the notice too');

  // A remote cannot pretend to be the planner.
  a.send({ action: 'navigate', slot: 1, url: 'https://example.com/b', byPlanner: true });
  await wait(100);
  assert.equal(core.slots[1].manuallyAssigned, true);
  a.close(); b.close(); server.stop();
});
