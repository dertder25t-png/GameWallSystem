'use strict';
// Ties the wall to its remotes. Every remote, whether it is a browser on this network
// (command socket) or a paired phone (cloud relay), goes through here, so they all see
// the same wall state, the same shared settings and the same notices.
//
// Nothing here needs Electron, so it runs under plain Node in the tests.

const { REMOTE_KEYS } = require('./shared-store');
const { createPlanner } = require('./planner');

const PLANNER_TICK_MS = 12_000;
const WATCHDOG_MS = 5_000;
const CLOUD_SYNC_DELAY_MS = 1_000;

class Hub {
  /**
   * @param parts { core, shared, server, bridge (optional), schedule, networks, log }
   */
  constructor({ core, shared, server, bridge = null, schedule, networks, log = () => {} }) {
    this.core = core;
    this.shared = shared;
    this.server = server;
    this.bridge = bridge;
    this.schedule = schedule;
    this.log = log;
    this.timers = [];
    this.cloudSyncTimer = null;
    this.cloudSyncing = false;
    this.cloudSyncAgain = false;

    core.publish = message => this.publish(message);
    core.getClients = () => [...server.getClientNames(), ...(bridge ? bridge.getClientNames() : [])];

    this.planner = createPlanner({
      shared,
      setRuntime: runtime => this.setShared('plannerRuntime', runtime),
      getSchedule: () => schedule.games,
      getNetworks: () => networks,
      wall: {
        get sessionActive() { return core.sessionActive; },
        get layout() { return core.layoutName; },
        visibleCount: () => core.visibleCount(),
        slots: () => core.plannerSlots(),
        snapshot: () => core.snapshot(),
        updateSlotGame: (slot, game) => core.updateSlotGame(slot, game),
      },
      apply: command => core.apply(command),
      notify: notice => this.publish({ type: 'notice', ...notice }),
      now: () => new Date(),
    });

    server.on('command', command => this.onCommand(command));
    server.on('clientJoined', () => this.onLocalJoin());
    if (bridge) {
      bridge.on('command', command => this.onCommand(command));
      bridge.on('clientJoined', () => { core.broadcastNow(); core.sendDisplays(); });
      bridge.on('online', () => this.syncWithCloud());
    }
  }

  /** Sends a message to every remote on this network and every paired phone. */
  publish(message) {
    this.server.broadcast(message);
    this.bridge?.publish(message);
  }

  onLocalJoin() {
    this.core.broadcastNow();
    this.core.sendDisplays();
    // Phones fetch the shared settings from the cloud copy; local remotes get them here.
    this.server.broadcast({ type: 'shared', doc: this.shared.doc });
  }

  /** A command from a remote (never from the planner). */
  onCommand(command) {
    try {
      delete command.byPlanner; // only the wall's own planner may mark a screen as planner-filled
      switch (command.action) {
        case 'sharedSet':
          // A remote on this network changed a shared setting.
          if (REMOTE_KEYS.has(command.key)) this.setShared(command.key, command.value, command.origin);
          break;
        case 'sharedPatch': {
          // A paired phone changed one; the relay already told the other phones.
          if (!command.viaCloud) break;
          const changed = this.shared.merge(command.patch);
          if (changed.length) this.server.broadcast({ type: 'shared', patch: this.pick(changed) });
          break;
        }
        case 'plannerActivate':
          if (typeof command.blockId === 'string') this.planner.activate(command.blockId);
          break;
        default:
          this.core.apply(command);
      }
    } catch (err) {
      this.log(`Command ${command?.action}`, err);
    }
  }

  pick(keys) {
    return Object.fromEntries(keys.map(key => [key, this.shared.doc[key]]));
  }

  /**
   * Changes a shared setting here, tells every remote, and saves it to the cloud copy.
   * `origin` identifies the remote page that made the change, so that page can tell
   * the message is its own change coming back.
   */
  setShared(key, value, origin) {
    const patch = this.shared.set(key, value);
    if (!patch) return;
    this.publish({ type: 'shared', patch, ...(typeof origin === 'string' ? { origin: origin.slice(0, 64) } : {}) });
    this.syncWithCloudSoon();
  }

  syncWithCloudSoon() {
    if (!this.bridge || this.cloudSyncTimer) return;
    this.cloudSyncTimer = setTimeout(() => {
      this.cloudSyncTimer = null;
      this.syncWithCloud();
    }, CLOUD_SYNC_DELAY_MS);
    this.cloudSyncTimer.unref?.();
  }

  /**
   * Two-way merge with the cloud copy (newest change per setting wins). Runs when the
   * link comes up and after every local change, so changes made on a phone while this
   * computer was off arrive here, and changes made here reach phones opened later.
   */
  async syncWithCloud() {
    if (!this.bridge) return;
    if (this.cloudSyncing) { this.cloudSyncAgain = true; return; }
    this.cloudSyncing = true;
    try {
      const merged = await this.bridge.syncShared(this.shared.doc);
      const changed = this.shared.merge(merged);
      if (changed.length) this.server.broadcast({ type: 'shared', patch: this.pick(changed) });
    } catch (err) {
      this.log('Shared settings sync', err); // retried on the next change or reconnect
    } finally {
      this.cloudSyncing = false;
      if (this.cloudSyncAgain) { this.cloudSyncAgain = false; this.syncWithCloudSoon(); }
    }
  }

  async plannerTick() {
    if (!this.core.sessionActive) return;
    try {
      await this.schedule.get();
      this.planner.tick();
    } catch (err) {
      this.log('Day Planner', err);
    }
  }

  start() {
    this.timers.push(setInterval(() => this.plannerTick(), PLANNER_TICK_MS));
    this.timers.push(setInterval(() => this.core.watchdog().catch(err => this.log('Watchdog', err)), WATCHDOG_MS));
  }

  stop() {
    this.timers.forEach(clearInterval);
    clearTimeout(this.cloudSyncTimer);
  }
}

module.exports = { Hub };
