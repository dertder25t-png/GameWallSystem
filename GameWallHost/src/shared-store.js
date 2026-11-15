'use strict';
// Settings every remote shares: the Day Planner, saved layouts, presets, pinned teams...
//
// One document, one entry per key: { v: value, t: time it was last changed (ms) }.
// Merging two copies keeps the newer entry for each key, so the wall, the cloud copy
// and every remote end up identical no matter what order changes arrive in.
// The same rule is implemented in the remote (app.js) and in the `wall` relay function.

const fs = require('fs');
const path = require('path');

// Keys a remote may write. plannerRuntime is written only by the wall itself.
const REMOTE_KEYS = new Set([
  'dayPlanner', 'customLayouts', 'presets', 'pinnedTeams', 'customGames',
  'subscriptions', 'customServices', 'signedInServices', 'lastScreenByTeam',
]);
const HOST_KEYS = new Set(['plannerRuntime']);
const MAX_ENTRY_BYTES = 128 * 1024;

function isEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && Number.isFinite(entry.t) && 'v' in entry;
}

/** Applies `incoming` entries to `doc`; returns the keys that changed. */
function mergeInto(doc, incoming) {
  const changed = [];
  if (!incoming || typeof incoming !== 'object') return changed;
  for (const [key, entry] of Object.entries(incoming)) {
    if (!REMOTE_KEYS.has(key) && !HOST_KEYS.has(key)) continue;
    if (!isEntry(entry)) continue;
    const current = doc[key];
    if (current && current.t >= entry.t) continue;
    doc[key] = { v: entry.v, t: entry.t };
    changed.push(key);
  }
  return changed;
}

class SharedStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.doc = {};
    this.lastStamp = 0;
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      mergeInto(this.doc, saved);
    } catch (_) {
      // No file yet, or a damaged one: start empty and let the cloud copy fill it in.
    }
  }

  get(key) { return this.doc[key]?.v; }

  /** Every change gets a later timestamp than the one before, even within a millisecond. */
  stamp() {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  /** A change made here (by the wall, or by a remote on the local network). */
  set(key, value) {
    if (!REMOTE_KEYS.has(key) && !HOST_KEYS.has(key)) return null;
    if (JSON.stringify(value ?? null).length > MAX_ENTRY_BYTES) return null;
    const t = Math.max(this.stamp(), (this.doc[key]?.t ?? 0) + 1);
    this.doc[key] = { v: value, t };
    this.save();
    return { [key]: this.doc[key] };
  }

  /** Entries that arrived from elsewhere; returns the keys that changed. */
  merge(incoming) {
    const changed = mergeInto(this.doc, incoming);
    if (changed.length) this.save();
    return changed;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.doc), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (_) {
      // Disk trouble must not take the wall down; the cloud copy still has the data.
    }
  }
}

module.exports = { SharedStore, mergeInto, REMOTE_KEYS, HOST_KEYS, MAX_ENTRY_BYTES };
