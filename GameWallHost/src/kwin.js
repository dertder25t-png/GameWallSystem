'use strict';
// Moving the wall to another monitor on a KDE Plasma (Wayland) desktop.
//
// Wayland doesn't let an app place its own windows, so setBounds() can't move the wall
// to another monitor there. KDE's window manager (KWin) can, and it takes small scripts
// over D-Bus: we load one that sends our window to the chosen monitor, run it, and
// unload it. Other Wayland desktops have no such interface (see wall-window.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const gdbus = (...args) => new Promise((resolve, reject) => {
  execFile('gdbus', ['call', '--session', '--dest', 'org.kde.KWin', ...args], { timeout: 5000 }, (err, stdout) => {
    if (err) reject(err); else resolve(stdout);
  });
});

/** True on a KDE Plasma Wayland session, where this is the way to move windows. */
function available(ozonePlatform) {
  return process.platform === 'linux'
    && Boolean(process.env.WAYLAND_DISPLAY)
    && ozonePlatform !== 'x11'
    && /kde/i.test(process.env.XDG_CURRENT_DESKTOP || '');
}

/** The KWin script: find our window (by process and title) and send it to the monitor at x,y. */
function script({ pid, caption, x, y }) {
  return `
    const target = workspace.screens.find(o => o.geometry.x === ${Number(x)} && o.geometry.y === ${Number(y)});
    if (target) {
      for (const w of workspace.windowList()) {
        if (w.pid === ${Number(pid)} && w.caption === ${JSON.stringify(String(caption))}) workspace.sendClientToScreen(w, target);
      }
    }`;
}

/** Asks KWin to put the window on the monitor whose top-left corner is at x,y. */
async function sendToMonitor(target) {
  const name = `gamewall-move-${process.pid}-${Date.now()}`;
  const file = path.join(os.tmpdir(), `${name}.js`);
  fs.writeFileSync(file, script(target), { mode: 0o600 });
  try {
    const loaded = await gdbus('--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.loadScript', file, name);
    const id = (loaded.match(/-?\d+/) || [])[0];
    if (id === undefined || Number(id) < 0) throw new Error('KWin refused the move script');
    await gdbus('--object-path', `/Scripting/Script${id}`, '--method', 'org.kde.kwin.Script.run');
  } finally {
    gdbus('--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.unloadScript', name).catch(() => {});
    fs.rm(file, { force: true }, () => {});
  }
}

module.exports = { available, sendToMonitor, script };
