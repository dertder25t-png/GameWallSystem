'use strict';
// "Start when I sign in", and the app-menu entry.
// Linux: desktop entries in ~/.config/autostart and ~/.local/share/applications.
// Windows / macOS: the operating system's login items.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const AUTOSTART_FILE = path.join(configHome, 'autostart', 'gamewall.desktop');
const LAUNCHER_FILE = path.join(dataHome, 'applications', 'gamewall.desktop');

// Desktop entries split Exec on spaces; quote each part.
const quote = part => `"${part.replace(/(["\\`$])/g, '\\$1')}"`;
// Start through gamewall.sh when it is there: it picks X11 or Wayland and clears
// variables that crash the Widevine build. Chromium needs both before it starts.
const launcher = () => path.join(app.getAppPath(), '..', 'gamewall.sh');
const command = extra => (fs.existsSync(launcher())
  ? [launcher(), ...extra]
  : [process.execPath, app.getAppPath(), ...extra]).map(quote).join(' ');

function desktopEntry(extraArgs, comment) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=GameWall',
    `Comment=${comment}`,
    `Exec=${command(extraArgs)}`,
    'Icon=video-display',
    'Terminal=false',
    'Categories=AudioVideo;Video;',
    '',
  ].join('\n');
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function isEnabled() {
  if (process.platform === 'linux') return fs.existsSync(AUTOSTART_FILE);
  return app.getLoginItemSettings({ path: process.execPath, args: [app.getAppPath(), '--background'] }).openAtLogin;
}

function setEnabled(enabled) {
  if (process.platform === 'linux') {
    if (enabled) write(AUTOSTART_FILE, desktopEntry(['--background'], 'Sports wall: waits in the tray for your phone'));
    else fs.rmSync(AUTOSTART_FILE, { force: true });
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: [app.getAppPath(), '--background'] });
}

/** Adds GameWall to the desktop's application menu (Linux only). */
function installLauncher() {
  if (process.platform !== 'linux') return;
  write(LAUNCHER_FILE, desktopEntry([], 'Sports wall controlled from your phone'));
}

/** Rewrites existing entries so they match how GameWall starts now (Linux only). */
function refresh() {
  if (process.platform !== 'linux') return;
  if (fs.existsSync(AUTOSTART_FILE)) setEnabled(true);
  if (fs.existsSync(LAUNCHER_FILE)) installLauncher();
}

module.exports = { isEnabled, setEnabled, installLauncher, refresh, AUTOSTART_FILE, LAUNCHER_FILE };
