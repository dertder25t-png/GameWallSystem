'use strict';
// The Day Planner ("Auto-Pilot"), run by the wall itself.
//
// This used to run inside every remote that had the Wall page open, each with its own
// private copy of the plan. A second phone opening the page would re-apply its own
// copy and change the wall. Now there is exactly one planner, here, working from the
// one shared plan; remotes only edit the plan and ask for a time slot to be activated.
//
// It needs no Electron: `ctx` supplies the wall, the shared settings and the schedule,
// which also makes it testable with plain Node.
//
// ctx = {
//   shared:   { get(key) }                 shared settings (dayPlanner, pinnedTeams...)
//   setRuntime(runtime)                    saves + publishes plannerRuntime
//   getSchedule() -> game[]                latest schedule
//   getNetworks() -> networks.json data
//   wall: {
//     sessionActive, layout, visibleCount(),
//     slots() -> [{ label, muted, manuallyAssigned, game }]   game = the slot's last game
//     snapshot()                           state for the remotes' Undo
//     updateSlotGame(slot, game)           refresh the stored score/status of a slot's game
//   }
//   apply(command)                         run a wall command (navigate, layout, mute...)
//   notify({ title, message, live, history })   toast on every remote
//   now() -> Date
// }

const { PRESETS } = require('./layouts');

const LAYOUT_VISIBLE_COUNT = { '1': 1, '2': 2, '4': 4, '6': 6, '8': 8, featured: 5, pip: 2, split3: 3 };
const AUTO_CLEAR_MS = 60 * 60 * 1000;

const DEFAULT_PLAN = {
  enabled: false,
  autoSwitchCompleted: true,
  otDelay: true,
  protectPinned: true,
  audioFocus: false,
  otPolicy: 'wait',
  otGraceMinutes: 20,
  manualOverridePrecedence: 'keepUntilNextBlock',
  missingGameFallback: 'autoSubstitute',
  blocks: [],
};

const gameTeams = game => [game.homeTeam, game.awayTeam].filter(Boolean);

function blockMinutes(block) {
  const [h, m] = String(block.time || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/** Accepts a pasted link; only normal http/https addresses are allowed. */
function normalizeLink(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
    return u.href;
  } catch (_) { return null; }
}

function linkGame(rule) {
  const url = normalizeLink(rule.value);
  if (!url) return null;
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) {}
  let h = 0;
  for (let c = 0; c < url.length; c++) h = (h * 31 + url.charCodeAt(c)) | 0;
  return {
    id: 'planner-link-' + (h >>> 0).toString(36),
    homeTeam: rule.label || host || 'Stream',
    awayTeam: '', state: 'pre', statusDetail: '', network: 'Custom', watchUrl: url, custom: true,
  };
}

/** Which page to open for a network, given the services the household subscribes to. */
function pickWatchUrl(networkName, subscriptions, networksData, fallbackUrl, customServices) {
  const subs = Array.isArray(subscriptions) ? subscriptions : [];
  if (customServices && networkName) {
    for (const [id, cs] of Object.entries(customServices)) {
      if (subs.includes(id) && String(cs?.label || '').toLowerCase().includes(String(networkName).toLowerCase()))
        return cs.defaultUrl || cs.loginUrl;
    }
  }
  if (!networksData) return fallbackUrl;
  const entry = networksData.networks?.[networkName];
  if (entry) {
    for (const serviceId of networksData.priority || [])
      if (subs.includes(serviceId) && entry[serviceId]) return entry[serviceId];
    for (const serviceId of subs)
      if (entry[serviceId]) return entry[serviceId];
  }
  for (const serviceId of networksData.priority || []) {
    if (subs.includes(serviceId)) {
      const url = networksData.services?.[serviceId]?.defaultUrl;
      if (url) return url;
    }
  }
  return networksData.default || fallbackUrl;
}

function createPlanner(ctx) {
  const endedAt = new Map(); // game id -> when we first saw it finished

  const plan = () => {
    const saved = ctx.shared.get('dayPlanner');
    return saved && Array.isArray(saved.blocks) ? { ...DEFAULT_PLAN, ...saved } : DEFAULT_PLAN;
  };
  const list = key => (Array.isArray(ctx.shared.get(key)) ? ctx.shared.get(key) : []);
  const runtime = () => {
    const saved = ctx.shared.get('plannerRuntime');
    return { executed: { ...(saved?.executed || {}) }, activeBlock: saved?.activeBlock || null };
  };
  const blockId = (block, index) => block.id || `idx-${index}`;

  function isPinnedGame(game) {
    const pinned = list('pinnedTeams');
    return gameTeams(game).some(team => pinned.some(p => team.toLowerCase().includes(String(p).toLowerCase())));
  }

  function rankGame(game) {
    let score = 0;
    if (isPinnedGame(game)) score += 300;
    if (game.state === 'in') {
      score += 100;
      if (!game.isRace && Number.isInteger(game.homeScore) && Number.isInteger(game.awayScore)) {
        const diff = Math.abs(game.homeScore - game.awayScore);
        if (diff <= 8) score += 50;
        else if (diff <= 14) score += 25;
      }
    } else if (game.state === 'pre' && game.kickoff) {
      const minutes = (new Date(game.kickoff) - ctx.now()) / 60000;
      if (minutes >= 0 && minutes <= 30) score += 60;
      else if (minutes > 30 && minutes <= 120) score += 30;
    }
    return score;
  }

  const candidates = () => [...list('customGames'), ...ctx.getSchedule()];

  function screenCount(layout) {
    if (!layout) return 4;
    if (layout.startsWith('custom:')) {
      const rects = ctx.shared.get('customLayouts')?.[layout.slice(7)];
      return Array.isArray(rects) ? rects.length : 4;
    }
    return LAYOUT_VISIBLE_COUNT[layout] ?? 4;
  }

  function assign(game, slot) {
    const label = game.custom ? game.homeTeam : `${game.awayTeam} @ ${game.homeTeam}`;
    const url = game.custom
      ? game.watchUrl
      : pickWatchUrl(game.network, ctx.shared.get('subscriptions'), ctx.getNetworks(), game.watchUrl, ctx.shared.get('customServices'));
    ctx.apply({
      action: 'navigate', slot, url, label, network: game.network, gameId: game.id,
      lastGameJson: JSON.stringify(game), byPlanner: true,
    });
    ctx.apply({ action: 'mute', slot, muted: false });
    return label;
  }

  // ---- a finished game is replaced by the best one not already showing ----
  function autoSwitchFinished(dp) {
    const slots = ctx.wall.slots();
    const visible = ctx.wall.visibleCount();
    const assigned = new Set(slots.map(s => s.game?.id).filter(Boolean));
    const schedule = ctx.getSchedule();

    for (let i = 0; i < visible; i++) {
      const slot = slots[i];
      if (!slot.label || !slot.game || slot.game.custom) continue;
      const live = schedule.find(g => g.id === slot.game.id);
      if (!live) continue;

      if (slot.game.state !== live.state || slot.game.statusDetail !== live.statusDetail
        || slot.game.homeScore !== live.homeScore || slot.game.awayScore !== live.awayScore) {
        ctx.wall.updateSlotGame(i, {
          ...slot.game, state: live.state, statusDetail: live.statusDetail,
          homeScore: live.homeScore, awayScore: live.awayScore,
        });
      }

      const finished = live.state === 'post' || String(live.statusDetail || '').toLowerCase().startsWith('final');
      if (!finished) continue;
      if (!endedAt.has(live.id)) endedAt.set(live.id, ctx.now().getTime());
      if (dp.autoSwitchCompleted === false) continue;
      if (dp.protectPinned && isPinnedGame(live)) continue;

      const next = candidates()
        .filter(g => !assigned.has(g.id) && g.state !== 'post')
        .sort((a, b) => rankGame(b) - rankGame(a))[0];
      if (!next) continue;

      const before = ctx.wall.snapshot();
      const oldLabel = slot.label;
      const newLabel = assign(next, i);
      assigned.add(next.id);
      ctx.notify({
        title: 'Game Ended — Auto-Switched',
        message: `Screen ${i + 1}: Replaced completed "${oldLabel}" with "${newLabel}".`,
        live: true,
        history: { type: 'autoSwitch', description: `Auto-Switched: Replaced completed "${oldLabel}" on Screen ${i + 1}`, before },
      });
    }
  }

  // ---- a closed screen forgets its finished game an hour after it ended ----
  function autoClearFinished() {
    const now = ctx.now().getTime();
    ctx.wall.slots().forEach((slot, i) => {
      if (slot.label || !slot.game) return;
      const id = slot.game.id;
      if (slot.game.state === 'post' && !endedAt.has(id)) endedAt.set(id, now);
      if (endedAt.has(id) && now - endedAt.get(id) >= AUTO_CLEAR_MS) {
        ctx.apply({ action: 'clear', slot: i });
        endedAt.delete(id);
      }
    });
  }

  // ---- sound follows the closest game late in the 4th quarter / overtime ----
  function audioFocus() {
    const slots = ctx.wall.slots();
    const visible = ctx.wall.visibleCount();
    let closest = -1;
    let minDiff = 999;
    for (let i = 0; i < visible; i++) {
      const game = slots[i].game;
      if (!game || game.state !== 'in') continue;
      const status = String(game.statusDetail || '').toLowerCase();
      if (!status.includes('ot') && !status.includes('4th')) continue;
      const diff = Math.abs((game.homeScore ?? 0) - (game.awayScore ?? 0));
      if (diff < minDiff) { minDiff = diff; closest = i; }
    }
    if (closest < 0 || !slots[closest].muted) return;
    slots.forEach((s, i) => {
      const shouldMute = i !== closest;
      if (s.muted !== shouldMute) ctx.apply({ action: 'mute', slot: i, muted: shouldMute });
    });
    ctx.notify({
      title: 'Audio Focus Auto-Switched',
      message: `Unmuted Screen ${closest + 1} (${slots[closest].label}) in close 4th quarter.`,
    });
  }

  function saveRuntime(rt, todayStr) {
    // Only today's marks matter; drop older ones so this never grows.
    for (const [id, date] of Object.entries(rt.executed)) if (date !== todayStr) delete rt.executed[id];
    ctx.setRuntime(rt);
  }

  // ---- the timeline: at each time slot's start, put its layout and games on the wall ----
  function runTimeline(dp) {
    if (!dp.enabled || !dp.blocks.length) return;
    const now = ctx.now();
    const todayStr = now.toDateString();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const rt = runtime();

    const ready = dp.blocks
      .map((block, index) => ({ block, id: blockId(block, index) }))
      .filter(({ block, id }) => rt.executed[id] !== todayStr && nowMinutes >= blockMinutes(block))
      .sort((a, b) => blockMinutes(a.block) - blockMinutes(b.block));
    if (!ready.length) return;
    const current = ready[ready.length - 1];

    // Don't cut away from a close game late in the 4th quarter or in overtime.
    const otPolicy = dp.otPolicy || (dp.otDelay !== false ? 'wait' : 'cutover');
    if (otPolicy !== 'cutover') {
      const closeGameOn = ctx.wall.slots().some(({ game }) => {
        if (!game || game.state !== 'in') return false;
        const diff = Math.abs((game.homeScore ?? 0) - (game.awayScore ?? 0));
        const status = String(game.statusDetail || '').toLowerCase();
        return status.includes('ot') || (status.includes('4th') && diff <= 8);
      });
      if (closeGameOn) {
        if (otPolicy === 'wait') return;
        if (otPolicy === 'grace' && nowMinutes - blockMinutes(current.block) < (dp.otGraceMinutes ?? 20)) return;
      }
    }

    for (const { id } of ready) rt.executed[id] = todayStr;
    rt.activeBlock = { id: current.id, at: now.getTime(), manual: false };
    saveRuntime(rt, todayStr);
    executeBlock(dp, current.block, false);
  }

  function executeBlock(dp, block, manual) {
    const before = ctx.wall.snapshot();
    const name = block.name || (manual ? 'Time slot' : 'Next Slate');

    if (block.layout && block.layout.startsWith('custom:')) {
      const rects = ctx.shared.get('customLayouts')?.[block.layout.slice(7)];
      if (Array.isArray(rects)) ctx.apply({ action: 'layout', layout: 'custom', rects });
    } else if (PRESETS[block.layout]) {
      ctx.apply({ action: 'layout', layout: block.layout });
    }

    const visible = screenCount(block.layout);
    const assigned = new Set();
    const fallback = dp.missingGameFallback || 'autoSubstitute';
    const protectManual = (dp.manualOverridePrecedence || 'keepUntilNextBlock') === 'protectUserAssigned';
    const slots = () => ctx.wall.slots();
    const rules = block.slotRules || [];

    // Pass 1: screens that keep what they have.
    for (let i = 0; i < visible; i++) {
      const s = slots()[i];
      if ((rules[i]?.type === 'keep' || (protectManual && s.manuallyAssigned)) && s.game) assigned.add(s.game.id);
    }

    // Pass 2: pasted links, pinned teams, specific teams / sports / networks.
    const schedule = ctx.getSchedule();
    for (let i = 0; i < visible; i++) {
      const rule = rules[i];
      if (!rule || rule.type === 'keep') continue;
      if (protectManual && slots()[i].manuallyAssigned) continue;

      if (rule.type === 'link') {
        const game = linkGame(rule);
        if (game) { assign(game, i); assigned.add(game.id); }
        else if (fallback === 'blank') ctx.apply({ action: 'close', slot: i });
        continue;
      }

      let pick = null;
      if (rule.type === 'pinned') {
        pick = schedule.find(g => isPinnedGame(g) && !assigned.has(g.id));
      } else if (rule.type === 'team' && rule.value) {
        const value = rule.value.toLowerCase();
        pick = schedule.find(g => gameTeams(g).some(t => t.toLowerCase().includes(value)) && !assigned.has(g.id));
      } else if (rule.type === 'sport' && rule.value) {
        const sport = rule.value.toLowerCase();
        pick = schedule.filter(g => (g.sport || 'football') === sport && !assigned.has(g.id))
          .sort((a, b) => rankGame(b) - rankGame(a))[0];
      } else if (rule.type === 'network' && rule.value) {
        const net = rule.value.toLowerCase();
        pick = schedule.find(g => String(g.network || '').toLowerCase().includes(net) && !assigned.has(g.id));
      }

      if (pick) { assign(pick, i); assigned.add(pick.id); }
      else if (fallback === 'blank') ctx.apply({ action: 'close', slot: i });
      else if (fallback === 'keepCurrent' && slots()[i].game) assigned.add(slots()[i].game.id);
    }

    // Pass 3: everything else gets the best games still unassigned.
    if (fallback === 'autoSubstitute') {
      const rest = candidates().filter(g => !assigned.has(g.id)).sort((a, b) => rankGame(b) - rankGame(a));
      let next = 0;
      for (let i = 0; i < visible; i++) {
        const s = slots()[i];
        if (rules[i]?.type === 'keep' && s.label) continue;
        if (protectManual && s.manuallyAssigned) continue;
        if (s.game && assigned.has(s.game.id)) continue;
        if (next >= rest.length) break;
        const game = rest[next++];
        assign(game, i);
        assigned.add(game.id);
      }
    }

    ctx.notify({
      title: manual ? 'Time Slot Activated' : 'Day Planner Slate Change',
      message: manual
        ? `"${name}" (${block.time}) is now on the wall.${dp.enabled ? ' The planner picks up again at the next scheduled slot.' : ''}`
        : `Transitioning to "${name}" (${block.time}).`,
      live: true,
      history: {
        type: 'dayPlannerSlate',
        description: `Day Planner: ${manual ? 'Activated' : 'Applied'} "${block.name || 'Slate'}" (${block.time})${manual ? ' manually' : ''}`,
        before,
      },
    });
  }

  return {
    /** Runs every few seconds. Does nothing while the wall is hidden. */
    tick() {
      if (!ctx.wall.sessionActive) return;
      const dp = plan();
      autoSwitchFinished(dp);
      if (dp.audioFocus) audioFocus();
      autoClearFinished();
      runTimeline(dp);
    },

    /**
     * "Activate time slot" on a remote: puts that slot on the wall now and treats it as
     * the current one until the next scheduled slot starts.
     */
    activate(id) {
      const dp = plan();
      const index = dp.blocks.findIndex((b, i) => blockId(b, i) === id);
      if (index < 0) return false;
      const block = dp.blocks[index];
      const now = ctx.now();
      const todayStr = now.toDateString();
      const nowMinutes = now.getHours() * 60 + now.getMinutes();
      const target = blockMinutes(block);
      const rt = runtime();

      // Slots whose start time already passed count as done for today, so the clock
      // can't fire an older slot over this one on its next tick.
      const laterSlotFirst = dp.blocks.some((b, i) => b !== block && rt.executed[blockId(b, i)] !== todayStr
        && blockMinutes(b) > nowMinutes && blockMinutes(b) < target);
      dp.blocks.forEach((b, i) => { if (blockMinutes(b) <= nowMinutes) rt.executed[blockId(b, i)] = todayStr; });
      // If this slot's own start is still ahead and nothing else is scheduled before it,
      // reaching it later would only re-apply the same slot, so skip that.
      if (!laterSlotFirst) rt.executed[id] = todayStr;

      rt.activeBlock = { id, at: now.getTime(), manual: true };
      saveRuntime(rt, todayStr);
      executeBlock(dp, block, true);
      return true;
    },
  };
}

module.exports = { createPlanner, pickWatchUrl, normalizeLink, linkGame, blockMinutes, DEFAULT_PLAN };
