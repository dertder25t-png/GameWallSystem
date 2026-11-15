'use strict';
// The wall's brain: what is on each screen, which layout is showing, and every rule
// that keeps 8 video players from knocking the graphics driver over. It never touches
// Electron directly; a "driver" does the drawing (wall-window.js), which keeps this
// file testable with plain Node.
//
// driver = {
//   show(), hide()                       bring the wall window up / take it down
//   layout(rects)                        position the screens (fractions of the wall)
//   load(slot, url)                      start (or change) a screen's page
//   unload(slot)                         destroy a screen's page entirely
//   setMuted(slot, muted), setVolume(slot, volume)
//   probe(slot) -> Promise<bool>         is the page still answering?
//   displays() -> [{ index, name, width, height }], primaryIndex()
//   moveToMonitor(index) -> bool
//   status(text, level)                  message on the wall ('info' | 'warn' | 'error')
//   identify(text)                       flash a big message on the wall
// }

const { RecoveryBackoff } = require('./backoff');
const layouts = require('./layouts');

const SLOT_COUNT = 8;
/** Gap between starting each stream when several load together. */
const STAGGER_MS = 900;
/** Probe failures in a row before a screen counts as stalled / gets reloaded. */
const STALLED_AFTER = 2;
const RELOAD_AFTER = 4;
/** GPU crashes within the window before the wall sheds load. */
const GPU_CRASH_LIMIT = 3;
const GPU_CRASH_WINDOW_MS = 10 * 60_000;
/** Screens still reloaded automatically once the GPU crash limit is hit. */
const SLOTS_KEPT_AFTER_GPU_CRASHES = 2;

// Public test clips for "test mode": Blender Foundation films, 1080p VP9, Wikimedia Commons.
const COMMONS = 'https://upload.wikimedia.org/wikipedia/commons/transcoded/';
const TEST_CLIPS = [
  COMMONS + 'c/c0/Big_Buck_Bunny_4K.webm/Big_Buck_Bunny_4K.webm.1080p.vp9.webm',
  COMMONS + 'a/a2/Elephants_Dream_%282006%29.webm/Elephants_Dream_%282006%29.webm.1080p.vp9.webm',
  COMMONS + 'f/f1/Sintel_movie_4K.webm/Sintel_movie_4K.webm.1080p.vp9.webm',
  COMMONS + '1/10/Tears_of_Steel_in_4k_-_Official_Blender_Foundation_release.webm/Tears_of_Steel_in_4k_-_Official_Blender_Foundation_release.webm.1080p.vp9.webm',
];
const TEST_URLS = Array.from({ length: SLOT_COUNT }, (_, i) => TEST_CLIPS[i % TEST_CLIPS.length]);

// Commands that put something on screen bring the wall up first.
const WALL_ACTIONS = new Set(['navigate', 'layout', 'test', 'restoreSnapshot', 'applyWallState', 'monitor']);

/** Screens only ever show web pages: file:, javascript:, data: and the like are refused. */
function isPlayableUrl(url) {
  if (typeof url !== 'string' || url.length > 4096) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) { return false; }
}

const isSlot = n => Number.isInteger(n) && n >= 0 && n < SLOT_COUNT;
const text = (value, max = 300) => (typeof value === 'string' ? value.slice(0, max) : null);

class WallCore {
  /**
   * @param driver see top of file
   * @param options { publish(message), deviceName, hostInfo, setTimer, clearTimer, now }
   */
  constructor(driver, options = {}) {
    this.driver = driver;
    this.publish = options.publish || (() => {});
    this.getClients = options.getClients || (() => []);
    this.deviceName = options.deviceName || 'GameWall';
    this.hostInfo = options.hostInfo || {};
    this.onSessionChange = options.onSessionChange || (() => {});
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || clearTimeout;
    this.now = options.now || (() => Date.now());

    this.revision = 1;
    this.layoutName = '4';
    this.customRects = null;
    this.rects = layouts.rectsFor('4');
    this.sessionActive = false;
    this.monitor = 0;
    this.slots = Array.from({ length: SLOT_COUNT }, (_, index) => ({
      index, url: null, label: null, network: null, muted: false, volume: 1, health: 'ok',
      gameId: null, lastUrl: null, lastLabel: null, lastNetwork: null, lastGameJson: null,
      manuallyAssigned: false,
    }));

    // What each screen should be playing, and why it might not be right now.
    this.wanted = new Array(SLOT_COUNT).fill(null);
    /** Has a URL but is outside the current layout, so its page is shut down. */
    this.parked = new Array(SLOT_COUNT).fill(false);
    /** Left blank on purpose after repeated GPU crashes, until a remote reloads it. */
    this.held = new Array(SLOT_COUNT).fill(false);
    this.loaded = new Array(SLOT_COUNT).fill(false);
    this.stallFailures = new Array(SLOT_COUNT).fill(0);
    this.backoff = Array.from({ length: SLOT_COUNT }, () => new RecoveryBackoff());

    this.pendingLoads = new Set();
    this.lastLoadAt = -Infinity;
    this.loadTimer = null;
    this.gpuCrashes = [];
    this.lastGpuCrash = -Infinity;
    this.gpuRecoveryGeneration = 0;
    this.watchdogRunning = false;
    this.broadcastTimer = null;
    this.gameCache = new Map();
  }

  // ------------------------------------------------------------------ state out

  wallState() {
    return {
      type: 'wallState',
      revision: this.revision,
      layout: this.layoutName,
      customRects: this.layoutName === 'custom' ? this.customRects : null,
      activeMonitor: this.monitor,
      slots: this.slots.map(({ manuallyAssigned, ...slot }) => slot),
      clients: this.getClients(),
      sessionActive: this.sessionActive,
      deviceName: this.deviceName,
      host: this.hostInfo,
    };
  }

  /** A burst of commands (a preset, a planner slate) becomes one state message. */
  changed() {
    this.revision++;
    this.broadcastSoon();
  }

  broadcastSoon() {
    if (this.broadcastTimer) return;
    this.broadcastTimer = this.setTimer(() => {
      this.broadcastTimer = null;
      this.publish(this.wallState());
    }, 40);
  }

  broadcastNow() {
    if (this.broadcastTimer) { this.clearTimer(this.broadcastTimer); this.broadcastTimer = null; }
    this.publish(this.wallState());
  }

  sendDisplays() {
    const displays = this.driver.displays();
    if (this.monitor >= displays.length) this.monitor = this.driver.primaryIndex();
    this.publish({ type: 'displays', selectedIndex: this.monitor, displays });
  }

  setHealth(slot, status) {
    if (this.slots[slot].health === status) return;
    this.slots[slot].health = status;
    this.publish({ type: 'slotHealth', slot, status });
    this.broadcastSoon();
  }

  // ------------------------------------------------------------------ for the planner

  /** The game last put on a screen (parsed once per change). */
  slotGame(slot) {
    const json = this.slots[slot].lastGameJson;
    if (!json) return null;
    if (!this.gameCache.has(json)) {
      if (this.gameCache.size > 64) this.gameCache.clear();
      let game = null;
      try { game = JSON.parse(json); } catch (_) {}
      this.gameCache.set(json, game && typeof game === 'object' ? game : null);
    }
    return this.gameCache.get(json);
  }

  plannerSlots() {
    return this.slots.map((s, i) => ({ label: s.label, muted: s.muted, manuallyAssigned: s.manuallyAssigned, game: this.slotGame(i) }));
  }

  updateSlotGame(slot, game) {
    this.slots[slot].lastGameJson = JSON.stringify(game);
    this.changed();
  }

  visibleCount() { return this.rects.length; }

  /** Wall state in the shape the remotes' Undo history uses. */
  snapshot() {
    return {
      layout: this.layoutName,
      customLayoutRects: this.customRects ? this.customRects.map(r => ({ ...r })) : null,
      slots: this.slots.map((s, i) => ({
        url: s.url, label: s.label, network: s.network, muted: s.muted, volume: s.volume, health: s.health,
        gameId: s.gameId, lastUrl: s.lastUrl, lastLabel: s.lastLabel, lastNetwork: s.lastNetwork,
        lastGame: this.slotGame(i),
      })),
    };
  }

  // ------------------------------------------------------------------ session

  ensureVisible() {
    this.driver.show();
    if (!this.sessionActive) {
      this.sessionActive = true;
      this.onSessionChange(true);
      this.broadcastSoon();
    }
  }

  /** Clears every screen, hides the wall and lets the computer sleep again. */
  endSession() {
    this.closeAll();
    this.driver.hide();
    if (this.sessionActive) {
      this.sessionActive = false;
      this.onSessionChange(false);
    }
    this.changed();
  }

  // ------------------------------------------------------------------ layout

  isShown(slot) { return slot < this.rects.length; }

  applyLayout(name, customRects) {
    if (String(name).toLowerCase() === 'custom' && Array.isArray(customRects) && customRects.length) {
      this.customRects = layouts.sanitizeCustomRects(customRects);
      this.rects = this.customRects;
      this.layoutName = 'custom';
    } else {
      this.layoutName = layouts.canonicalName(name);
      this.rects = layouts.rectsFor(this.layoutName);
      this.customRects = null;
    }
    this.driver.layout(this.rects);
    this.updateParking();
  }

  /**
   * A screen outside the layout would keep decoding its video and playing its sound
   * for nobody. Shut those down, and bring them back when the layout shows them again.
   */
  updateParking() {
    for (let i = 0; i < SLOT_COUNT; i++) {
      const shown = this.isShown(i);
      if (!shown && !this.parked[i] && this.wanted[i]) {
        this.parked[i] = true;
        this.unloadSlot(i);
      } else if (shown && this.parked[i]) {
        this.parked[i] = false;
        if (this.wanted[i] && !this.held[i]) this.pendingLoads.add(i);
      }
    }
    this.pumpLoads();
  }

  // ------------------------------------------------------------------ loading

  unloadSlot(slot) {
    this.pendingLoads.delete(slot);
    this.loaded[slot] = false;
    this.stallFailures[slot] = 0;
    this.driver.unload(slot);
  }

  /**
   * Points a screen at a URL (or clears it with null). Outside the current layout the
   * URL is remembered but nothing plays until the screen is shown.
   */
  loadSlot(slot, url) {
    this.wanted[slot] = url || null;
    this.stallFailures[slot] = 0;
    this.backoff[slot].reset();
    this.held[slot] = false; // a new load from a remote lifts the GPU-crash hold

    if (!this.wanted[slot]) {
      this.parked[slot] = false;
      this.unloadSlot(slot);
    } else if (!this.isShown(slot)) {
      this.parked[slot] = true;
      this.unloadSlot(slot);
    } else {
      this.parked[slot] = false;
      this.pendingLoads.add(slot);
      this.pumpLoads();
    }
  }

  /**
   * Starting several streams in the same instant is the heaviest thing the wall does
   * to the GPU, so every start, whatever asked for it, goes through this queue and
   * they begin one after another.
   */
  pumpLoads() {
    if (this.loadTimer || !this.pendingLoads.size) return;
    const wait = this.lastLoadAt + STAGGER_MS - this.now();
    if (wait > 0) {
      this.loadTimer = this.setTimer(() => { this.loadTimer = null; this.pumpLoads(); }, wait);
      return;
    }
    const slot = Math.min(...this.pendingLoads);
    this.pendingLoads.delete(slot);
    if (this.wanted[slot] && this.isShown(slot) && !this.held[slot]) {
      this.lastLoadAt = this.now();
      this.loaded[slot] = true;
      this.driver.load(slot, this.wanted[slot]);
      this.driver.setMuted(slot, this.slots[slot].muted);
    }
    this.pumpLoads();
  }

  closeAll() {
    this.gpuRecoveryGeneration++; // stops a GPU-crash recovery still bringing screens back
    for (let i = 0; i < SLOT_COUNT; i++) {
      this.loadSlot(i, null);
      Object.assign(this.slots[i], { url: null, label: null, network: null, health: 'ok' });
    }
    this.driver.status('', 'info');
  }

  // ------------------------------------------------------------------ recovery

  recoverSlot(slot) {
    this.stallFailures[slot] = 0;
    if (!this.wanted[slot] || this.parked[slot] || this.held[slot]) return;
    this.setHealth(slot, 'recovered');
    this.pendingLoads.add(slot);
    this.pumpLoads();
  }

  /** Reloads a screen, but backs off if it keeps failing. */
  scheduleRecovery(slot) {
    if (!this.backoff[slot].tryRecover(this.now())) {
      this.setHealth(slot, 'stalled');
      return;
    }
    this.recoverSlot(slot);
  }

  /** The driver reports a screen's page finished loading. */
  onLoaded(slot) {
    if (this.held[slot] || !this.wanted[slot]) return;
    this.setHealth(slot, 'ok');
    this.driver.setVolume(slot, this.slots[slot].volume);
  }

  /** The driver reports a screen's page crashed, hung or failed to load. */
  onSlotFailed(slot) {
    if (!this.wanted[slot] || this.parked[slot] || this.held[slot]) return;
    this.scheduleRecovery(slot);
  }

  /**
   * The shared GPU process died (driver reset, out of video memory...). Reloading every
   * stream at once is the exact load that knocked it over, so: wait for the driver to
   * settle, bring screens back one at a time, and shed load if it keeps happening.
   */
  onGpuCrash() {
    const now = this.now();
    if (now - this.lastGpuCrash < 5000) return; // one crash, reported more than once
    this.lastGpuCrash = now;
    this.gpuCrashes = this.gpuCrashes.filter(t => now - t <= GPU_CRASH_WINDOW_MS);
    this.gpuCrashes.push(now);
    const shedLoad = this.gpuCrashes.length >= GPU_CRASH_LIMIT;
    const generation = ++this.gpuRecoveryGeneration;

    this.driver.status(shedLoad
      ? `Graphics driver crashed ${this.gpuCrashes.length} times in 10 min. Bringing back ${SLOTS_KEPT_AFTER_GPU_CRASHES} screens only; reload the others from your phone.`
      : 'Graphics driver reset. Bringing screens back one at a time…', 'warn');

    const order = [];
    for (let i = 0; i < SLOT_COUNT; i++) if (this.wanted[i] && !this.parked[i] && !this.held[i]) order.push(i);
    let kept = 0;
    const next = () => {
      if (generation !== this.gpuRecoveryGeneration) return;
      const slot = order.shift();
      if (slot === undefined) { this.driver.status('', 'info'); return; }
      if (!this.wanted[slot] || this.parked[slot]) { next(); return; }
      if (shedLoad && kept >= SLOTS_KEPT_AFTER_GPU_CRASHES) {
        this.held[slot] = true;
        this.unloadSlot(slot);
        this.setHealth(slot, 'stalled');
        next();
        return;
      }
      kept++;
      this.recoverSlot(slot);
      this.setTimer(next, 2000);
    };
    this.setTimer(next, 4000);
  }

  /** Every few seconds: is each playing screen's page still answering? */
  async watchdog() {
    if (this.watchdogRunning || !this.sessionActive) return;
    this.watchdogRunning = true;
    try {
      const probes = [];
      for (let i = 0; i < SLOT_COUNT; i++) {
        if (!this.wanted[i] || this.parked[i] || this.held[i] || !this.loaded[i]) { this.stallFailures[i] = 0; continue; }
        probes.push({ slot: i, url: this.wanted[i], ok: Promise.resolve(this.driver.probe(i)).catch(() => false) });
      }
      for (const { slot, url, ok } of probes) {
        const healthy = await ok;
        // Closed, parked, held or given a new stream while we waited.
        if (this.wanted[slot] !== url || this.parked[slot] || this.held[slot] || !this.loaded[slot]) continue;
        if (healthy) {
          this.backoff[slot].reportHealthy(this.now());
          this.stallFailures[slot] = 0;
          if (this.slots[slot].health === 'stalled') this.setHealth(slot, 'ok');
          continue;
        }
        this.backoff[slot].reportUnhealthy();
        if (++this.stallFailures[slot] >= RELOAD_AFTER) {
          this.stallFailures[slot] = 0;
          this.scheduleRecovery(slot);
        } else if (this.stallFailures[slot] >= STALLED_AFTER) {
          this.setHealth(slot, 'stalled');
        }
      }
    } finally {
      this.watchdogRunning = false;
    }
  }

  // ------------------------------------------------------------------ monitors

  moveToMonitor(index) {
    const displays = this.driver.displays();
    if (!Number.isInteger(index) || index < 0 || index >= displays.length) {
      this.driver.status(`Invalid monitor selection: ${index}`, 'warn');
      return;
    }
    if (!this.driver.moveToMonitor(index)) return;
    this.monitor = index;
    this.sendDisplays();
    this.broadcastSoon();
  }

  /** A monitor was plugged in, unplugged or changed mode. */
  onDisplaysChanged() {
    const displays = this.driver.displays();
    if (this.monitor >= displays.length) {
      // The wall's monitor went away: put the wall back on the main screen.
      this.monitor = this.driver.primaryIndex();
      if (this.sessionActive) this.driver.moveToMonitor(this.monitor);
    }
    this.driver.layout(this.rects);
    this.sendDisplays();
  }

  // ------------------------------------------------------------------ commands

  /** Runs one command. Returns false if the action isn't a wall command. */
  apply(cmd) {
    if (!cmd || typeof cmd.action !== 'string') return false;
    if (WALL_ACTIONS.has(cmd.action)) this.ensureVisible();
    const slot = cmd.slot;
    const s = isSlot(slot) ? this.slots[slot] : null;

    switch (cmd.action) {
      case 'navigate': {
        if (!s || cmd.url == null) break;
        if (!isPlayableUrl(cmd.url)) {
          this.driver.status(`Screen ${slot + 1}: ignored a link that isn't a web address.`, 'warn');
          break;
        }
        this.loadSlot(slot, cmd.url);
        s.url = cmd.url;
        s.label = text(cmd.label) ?? s.label ?? cmd.url;
        s.network = text(cmd.network) ?? s.network;
        s.gameId = text(cmd.gameId) ?? s.gameId;
        s.lastUrl = cmd.url;
        s.lastLabel = s.label;
        s.lastNetwork = s.network;
        if (typeof cmd.lastGameJson === 'string') s.lastGameJson = cmd.lastGameJson.slice(0, 16 * 1024);
        s.manuallyAssigned = !cmd.byPlanner;
        this.changed();
        break;
      }
      case 'mute':
        if (!s || typeof cmd.muted !== 'boolean') break;
        s.muted = cmd.muted;
        this.driver.setMuted(slot, cmd.muted);
        this.changed();
        break;
      case 'volume': {
        if (!s || !Number.isFinite(cmd.volume)) break;
        s.volume = Math.min(1, Math.max(0, cmd.volume));
        this.driver.setVolume(slot, s.volume);
        this.changed();
        break;
      }
      case 'close':
        if (!s) break;
        this.loadSlot(slot, null);
        Object.assign(s, { url: null, label: null, network: null });
        this.setHealth(slot, 'ok');
        this.changed();
        break;
      case 'clear':
        if (!s) break;
        this.loadSlot(slot, null);
        Object.assign(s, {
          url: null, label: null, network: null, gameId: null,
          lastUrl: null, lastLabel: null, lastNetwork: null, lastGameJson: null, manuallyAssigned: false,
        });
        this.setHealth(slot, 'ok');
        this.changed();
        break;
      case 'closeAll':
        this.closeAll();
        this.changed();
        break;
      case 'endSession':
        this.endSession();
        break;
      case 'identify':
        this.driver.identify(`This is ${this.deviceName}` + (cmd.from ? ` (asked by ${text(cmd.from, 40)})` : ''));
        break;
      case 'layout':
        if (typeof cmd.layout !== 'string') break;
        this.applyLayout(cmd.layout, cmd.rects);
        this.changed();
        break;
      case 'restoreSnapshot':
      case 'applyWallState':
        if (cmd.snapshot && typeof cmd.snapshot === 'object') this.restoreSnapshot(cmd.snapshot);
        break;
      case 'syncSlot':
        if (!s) break;
        if (typeof cmd.label === 'string') s.label = text(cmd.label);
        if (typeof cmd.network === 'string') s.network = text(cmd.network);
        if (typeof cmd.gameId === 'string') s.gameId = text(cmd.gameId);
        if (typeof cmd.lastGameJson === 'string') s.lastGameJson = cmd.lastGameJson.slice(0, 16 * 1024);
        this.changed();
        break;
      case 'wallState':
        this.broadcastNow();
        break;
      case 'test':
        this.applyLayout('8');
        TEST_URLS.forEach((url, i) => {
          this.loadSlot(i, url);
          Object.assign(this.slots[i], { url, label: `Test clip ${i + 1}`, network: 'Test mode' });
        });
        this.changed();
        break;
      case 'displays':
        this.sendDisplays();
        break;
      case 'monitor':
        this.moveToMonitor(cmd.monitor);
        break;
      default:
        return false;
    }
    return true;
  }

  /** Undo / presets: put the wall back the way a snapshot describes it. */
  restoreSnapshot(snapshot) {
    const layoutName = typeof snapshot.layout === 'string' && snapshot.layout ? snapshot.layout : '4';
    this.applyLayout(layoutName, snapshot.customRects || snapshot.customLayoutRects);

    if (Array.isArray(snapshot.slots)) {
      snapshot.slots.slice(0, SLOT_COUNT).forEach((target, i) => {
        if (!target || typeof target !== 'object') return; // screens it doesn't mention keep what they show
        const s = this.slots[i];
        const lastGameJson = typeof target.lastGameJson === 'string' ? target.lastGameJson
          : target.lastGame ? JSON.stringify(target.lastGame) : null;
        Object.assign(s, {
          label: text(target.label), network: text(target.network), gameId: text(target.gameId),
          lastUrl: isPlayableUrl(target.lastUrl) ? target.lastUrl : null,
          lastLabel: text(target.lastLabel), lastNetwork: text(target.lastNetwork),
          lastGameJson: lastGameJson ? lastGameJson.slice(0, 16 * 1024) : null,
          muted: Boolean(target.muted),
          volume: Number.isFinite(target.volume) ? Math.min(1, Math.max(0, target.volume)) : 1,
        });
        s.url = isPlayableUrl(target.url) ? target.url : null;
        this.loadSlot(i, s.url);
        this.driver.setMuted(i, s.muted);
      });
    }
    this.changed();
  }
}

module.exports = { WallCore, isPlayableUrl, SLOT_COUNT, STAGGER_MS, TEST_URLS, WALL_ACTIONS };
