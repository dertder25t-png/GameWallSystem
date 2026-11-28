'use strict';
// Draws the wall: one borderless full-screen window, and inside it one Chromium view
// per playing screen. This is the "driver" wall-core.js talks to.
//
// How it keeps many screens cheap:
//  - A screen's browser only exists while it is playing AND visible in the layout.
//    Closed or off-layout screens are destroyed outright (no idle renderer process,
//    no background decoding), not parked on a blank page.
//  - Every screen shares one login session and one GPU process, and each view is
//    exactly the size of its tile, so players pick a bitrate that fits the tile.
//  - Hardware video decoding is switched on in main.js (VA-API on Linux).

const path = require('path');
const { app, BrowserWindow, WebContentsView, screen, session, powerSaveBlocker } = require('electron');
const kwin = require('./kwin');

const PARTITION = 'persist:gamewall';
/** The wall window's title; KDE finds the window by it (with our process id) to move it. */
const WINDOW_TITLE = 'GameWall';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PROBE_TIMEOUT_MS = 1500;
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write']);
// Streaming services that check where you are (local channels, blackouts) ask for this.
// It is allowed only while the wall has a location to give (see setLocation).
const LOCATION_PERMISSION = 'geolocation';
// Console errors worth keeping: they usually say why a video stopped (decoder, DRM licence).
const PLAYBACK_CONSOLE = /drm|widevine|licen[cs]e|\beme\b|keysystem|decod|pipeline|playback|media ?error|RUNUNK/i;
const CONSOLE_LOG_LIMIT = 20;
// A screen showing a player error box is refreshed where it is (so a live channel stays on
// that channel, not the saved link such as a TV guide). Waits 1, 2, 4 ... up to 10 min
// between refreshes while the same screen keeps failing.
const PLAYER_RETRY_MIN_MS = 60_000;
const PLAYER_RETRY_MAX_MS = 10 * 60_000; // per screen per page load, so a chatty page can't flood the log
// Runs in each screen's page on every watchdog check. It reports the page state and any
// player error: the <video> element's own error (Chromium names the cause, for example
// PIPELINE_ERROR_DECODE or a decrypt error) or an error box drawn by the streaming site.
// The page text is read only when the video isn't playing, so playing screens stay cheap.
const PLAYER_CHECK_SCRIPT = `(() => {
  if (!window.__gwVideoErrors) {
    window.__gwVideoErrors = [];
    document.addEventListener('error', e => {
      const t = e.target;
      if (t && t.tagName === 'VIDEO' && t.error && t.__gwSeen !== t.error) {
        t.__gwSeen = t.error;
        window.__gwVideoErrors.push('video error ' + t.error.code + ': ' + (t.error.message || '(no message)'));
      }
    }, true);
  }
  const result = { ready: document.readyState, errors: window.__gwVideoErrors.splice(0), shown: null };
  const v = document.querySelector('video');
  if (v && v.error && v.__gwSeen !== v.error) {
    v.__gwSeen = v.error;
    result.errors.push('video error ' + v.error.code + ': ' + (v.error.message || '(no message)'));
  }
  if (!v || v.paused || v.ended || v.error) {
    const text = (document.body && document.body.innerText) || '';
    const box = text.match(/Error playing video|We encountered an error playing/i);
    if (box) {
      const code = text.match(/Error Code:\\s*([A-Z0-9_-]+)/i);
      const id = text.match(/Unique Error ID:\\s*([A-F0-9-]+)/i);
      result.shown = box[0] + (code ? ' (code ' + code[1] + ')' : '') + (id ? ' id ' + id[1] : '');
    }
  }
  return result;
})()`;

class WallWindow {
  constructor({ windowed = false } = {}) {
    this.windowed = windowed;
    this.core = null; // set by main.js once the core exists
    this.window = null;
    this.views = new Map(); // slot -> WebContentsView
    this.rects = [];
    this.overlay = null;
    this.overlayTimer = null;
    this.overlayPinned = false;
    this.monitorIndex = null;
    this.keepAwakeId = null;
    this.quitting = false;
    this.onKey = () => {};
    /** Set by main.js: writes a line to errors.log. */
    this.log = () => {};
    /** slot -> the player error last logged, so one stuck error box is logged once. */
    this.lastPlayerError = new Map();
    /** slot -> { at, wait } for refreshing a screen that shows a player error box. */
    this.playerRetry = new Map();
    this.sessionReady = false;
    this.moveGeneration = 0;
    /** { latitude, longitude, accuracy } every screen reports, or null (location refused). */
    this.location = null;
  }

  // ------------------------------------------------------------------ session

  /** One shared, persistent profile: sign in to a service once and every screen has it. */
  get session() {
    const ses = session.fromPartition(PARTITION);
    if (!this.sessionReady) {
      this.sessionReady = true;
      // Streaming sites turn away browsers they don't recognise; present as plain Chrome.
      ses.setUserAgent(ses.getUserAgent().replace(/\s(gamewall-host|Electron)\/\S+/gi, ''));
      // Linux can't decode Dolby audio but this build says it can; see codec-preload.js.
      if (process.platform === 'linux') {
        ses.registerPreloadScript({ type: 'frame', id: 'gamewall-codecs', filePath: path.join(__dirname, 'codec-preload.js') });
      }
      const allowed = permission => ALLOWED_PERMISSIONS.has(permission)
        || (permission === LOCATION_PERMISSION && this.location !== null);
      ses.setPermissionRequestHandler((_wc, permission, done) => done(allowed(permission)));
      ses.setPermissionCheckHandler((_wc, permission) => allowed(permission));
    }
    return ses;
  }

  // ------------------------------------------------------------------ window

  displayList() { return screen.getAllDisplays(); }

  displays() {
    return this.displayList().map((d, index) => ({
      index,
      name: d.label || `Monitor ${index + 1}${d.id === screen.getPrimaryDisplay().id ? ' (main)' : ''}`,
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    }));
  }

  primaryIndex() {
    const primary = screen.getPrimaryDisplay().id;
    return Math.max(0, this.displayList().findIndex(d => d.id === primary));
  }

  ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const list = this.displayList();
    const display = list[this.monitorIndex ?? this.primaryIndex()] || screen.getPrimaryDisplay();
    const bounds = this.windowed
      ? { x: display.bounds.x + 60, y: display.bounds.y + 60, width: 1280, height: 720 }
      : display.bounds;

    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: this.windowed,
      backgroundColor: '#000000',
      title: WINDOW_TITLE,
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.setMenu(null);
    win.on('page-title-updated', event => event.preventDefault()); // keep the title KDE looks for
    win.loadFile(path.join(__dirname, 'ui', 'wall.html'));
    win.on('resize', () => this.applyBounds());
    win.on('enter-full-screen', () => this.applyBounds());
    win.on('close', event => {
      // Closing the wall (Alt+F4, task switcher) ends the session; only "Quit" exits.
      if (this.quitting) return;
      event.preventDefault();
      this.core?.endSession();
    });
    // Keys only reach here when no screen has the keyboard, so typing into a
    // streaming site's login form never triggers these.
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown') this.onKey(input.key);
    });
    this.window = win;
    this.createOverlay();
    return win;
  }

  show() {
    const win = this.ensureWindow();
    if (!win.isVisible()) {
      win.show();
      if (!this.windowed) {
        // On KDE Wayland a new window opens wherever KWin likes; put it on the chosen monitor.
        if (this.movesThroughKwin() && this.monitorIndex !== null) this.moveToMonitor(this.monitorIndex);
        else win.setFullScreen(true);
      }
    }
    if (win.isMinimized()) win.restore();
    this.setKeepAwake(true);
    this.applyBounds();
  }

  hide() {
    if (this.window && !this.window.isDestroyed()) {
      if (this.window.isFullScreen()) this.window.setFullScreen(false);
      this.window.hide();
    }
    this.setKeepAwake(false);
  }

  /** Keeps the display from sleeping while the wall is showing. */
  setKeepAwake(on) {
    if (on && this.keepAwakeId === null) this.keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
    if (!on && this.keepAwakeId !== null) {
      powerSaveBlocker.stop(this.keepAwakeId);
      this.keepAwakeId = null;
    }
  }

  /** True on KDE Wayland, where only the window manager can move the wall (see kwin.js). */
  movesThroughKwin() {
    return kwin.available(app.commandLine.getSwitchValue('ozone-platform'));
  }

  /**
   * Puts the wall on another monitor. X11 and Windows: the window moves itself.
   * KDE Wayland: KWin moves it. Other Wayland desktops can't move windows for an app,
   * so the wall says so instead of pretending.
   */
  moveToMonitor(index) {
    const display = this.displayList()[index];
    if (!display) return false;
    this.monitorIndex = index;
    const win = this.window;
    if (!win || win.isDestroyed() || this.windowed || !win.isVisible()) return true; // applied when shown

    if (this.movesThroughKwin()) {
      const move = ++this.moveGeneration;
      (async () => {
        // A full-screen window can't change monitors; leave full screen, move, re-enter.
        if (win.isFullScreen()) { win.setFullScreen(false); await wait(400); }
        await kwin.sendToMonitor({ pid: process.pid, caption: WINDOW_TITLE, x: display.bounds.x, y: display.bounds.y });
        await wait(300);
        if (move === this.moveGeneration && !win.isDestroyed() && win.isVisible()) win.setFullScreen(true);
      })().catch(err => {
        if (!win.isDestroyed() && win.isVisible()) win.setFullScreen(true);
        this.status(`Couldn't move the wall to ${display.label || `monitor ${index + 1}`}: ${err.message}`, 'warn');
      });
      return true;
    }

    if (process.platform === 'linux' && process.env.WAYLAND_DISPLAY && app.commandLine.getSwitchValue('ozone-platform') !== 'x11') {
      this.status('This desktop doesn\u2019t let apps move their windows. Drag the wall to the other monitor, or start GameWall with GAMEWALL_OZONE=x11.', 'warn');
      return true;
    }

    const wasFullScreen = win.isFullScreen();
    if (wasFullScreen) win.setFullScreen(false);
    win.setBounds(display.bounds);
    if (wasFullScreen || win.isVisible()) win.setFullScreen(true);
    return true;
  }

  destroy() {
    this.quitting = true;
    this.setKeepAwake(false);
    for (const slot of [...this.views.keys()]) this.unload(slot);
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
  }

  // ------------------------------------------------------------------ screens

  layout(rects) {
    this.rects = rects;
    this.applyBounds();
  }

  applyBounds() {
    if (!this.window || this.window.isDestroyed()) return;
    const [width, height] = this.window.getContentSize();
    if (width <= 0 || height <= 0) return;
    for (const [slot, view] of this.views) {
      const rect = this.rects[slot];
      if (!rect) { view.setVisible(false); continue; }
      const x = Math.round(rect.x * width);
      const y = Math.round(rect.y * height);
      // 1px inset leaves a thin black line between screens.
      view.setBounds({
        x: x + 1, y: y + 1,
        width: Math.max(0, Math.round(rect.width * width) - 2),
        height: Math.max(0, Math.round(rect.height * height) - 2),
      });
      view.setVisible(true);
    }
    if (this.overlay) this.overlay.setBounds({ x: 12, y: 12, width: Math.min(width - 24, 1100), height: 96 });
  }

  /** Higher-numbered screens sit on top (picture-in-picture), the status message above all. */
  restack() {
    const root = this.window.contentView;
    for (const slot of [...this.views.keys()].sort((a, b) => a - b)) root.addChildView(this.views.get(slot));
    if (this.overlay) root.addChildView(this.overlay);
  }

  load(slot, url) {
    this.ensureWindow();
    let view = this.views.get(slot);
    if (!view) {
      view = new WebContentsView({
        webPreferences: { session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      view.setBackgroundColor('#000000');
      const wc = view.webContents;
      wc.on('did-finish-load', () => this.core?.onLoaded(slot));
      wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) this.core?.onSlotFailed(slot); // -3 = we navigated away
      });
      wc.on('render-process-gone', (_e, details) => {
        if (details.reason !== 'clean-exit') this.core?.onSlotFailed(slot);
      });
      wc.on('unresponsive', () => this.core?.onSlotFailed(slot));
      this.watchConsole(slot, wc);
      this.watchLocation(wc);
      // Sign-in pop-ups (TV-provider logins) open as small windows sharing the same login.
      wc.setWindowOpenHandler(({ url: target }) => {
        if (!/^https?:/i.test(target)) return { action: 'deny' };
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: this.window, width: 900, height: 700, autoHideMenuBar: true,
            webPreferences: { session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false },
          },
        };
      });
      // Sign-in pop-ups get the same location as their screen.
      wc.on('did-create-window', child => this.watchLocation(child.webContents));
      this.views.set(slot, view);
      this.restack();
      this.applyBounds();
    }
    this.applyLocation(view.webContents);
    view.webContents.loadURL(url).catch(() => { /* reported through did-fail-load */ });
  }

  unload(slot) {
    const view = this.views.get(slot);
    if (!view) return;
    this.views.delete(slot);
    this.lastPlayerError.delete(slot);
    this.playerRetry.delete(slot);
    view.webContents.removeAllListeners();
    try { this.window?.contentView.removeChildView(view); } catch (_) {}
    try { view.webContents.close({ waitForBeforeUnload: false }); } catch (_) {}
  }

  setMuted(slot, muted) {
    this.views.get(slot)?.webContents.setAudioMuted(Boolean(muted));
  }

  setVolume(slot, volume) {
    // Chromium has no per-page volume beyond mute, so set it on the media elements.
    const wc = this.views.get(slot)?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.executeJavaScript(`document.querySelectorAll('video,audio').forEach(m => { m.volume = ${Number(volume) || 0}; });`, true)
      .catch(() => {});
  }

  probe(slot) {
    const wc = this.views.get(slot)?.webContents;
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return Promise.resolve(false);
    if (wc.isLoadingMainFrame()) return Promise.resolve(true); // still loading is not a stall
    return Promise.race([
      wc.executeJavaScript(PLAYER_CHECK_SCRIPT, true).then(r => this.checkPlayer(slot, wc, r), () => false),
      new Promise(resolve => setTimeout(() => resolve(false), PROBE_TIMEOUT_MS)),
    ]);
  }

  /** Logs a screen's player errors and refreshes a screen showing a player error box. */
  checkPlayer(slot, wc, result, now = Date.now()) {
    if (!result || !result.ready) return false;
    const where = `Screen ${slot + 1}`;
    let url = '';
    try { url = new URL(wc.getURL()).host; } catch (_) { /* no page yet */ }
    for (const err of result.errors || []) this.log(where, `${url} ${err}`);
    if (!result.shown) {
      this.lastPlayerError.delete(slot);
      return true;
    }
    if (this.lastPlayerError.get(slot) !== result.shown) {
      this.lastPlayerError.set(slot, result.shown);
      this.log(where, `${url} showed "${result.shown}"`);
    }
    const retry = this.playerRetry.get(slot);
    if (!retry || now - retry.at >= retry.wait) {
      // Healthy for a while since the last refresh: start the waits over.
      const wait = retry && now - retry.at < retry.wait * 3 ? Math.min(retry.wait * 2, PLAYER_RETRY_MAX_MS) : PLAYER_RETRY_MIN_MS;
      this.playerRetry.set(slot, { at: now, wait });
      this.lastPlayerError.delete(slot);
      this.log(where, `refreshing the page (next try no sooner than ${wait / 60_000} min)`);
      wc.reload();
    }
    return true; // the page answers; refreshing it in place beats reloading the saved link
  }

  /** Keeps a page's playback-related console errors, which say why a video stopped. */
  watchConsole(slot, wc) {
    let count = 0;
    wc.on('did-start-navigation', (_e, _url, _inPlace, isMainFrame) => { if (isMainFrame) count = 0; });
    wc.on('console-message', event => {
      const message = String(event.message || '');
      if (event.level !== 'error' || !PLAYBACK_CONSOLE.test(message)) return;
      if (++count > CONSOLE_LOG_LIMIT) return;
      this.log(`Screen ${slot + 1} console`, message.slice(0, 500)
        + (count === CONSOLE_LOG_LIMIT ? ' (further console errors on this page not logged)' : ''));
    });
  }

  /** What each screen's main video is doing: size, frames shown and frames dropped. */
  async videoStats() {
    const script = `(() => {
      const v = document.querySelector('video');
      if (!v) return null;
      const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : {};
      return { width: v.videoWidth, height: v.videoHeight, paused: v.paused,
               frames: q.totalVideoFrames || 0, dropped: q.droppedVideoFrames || 0 };
    })()`;
    const stats = [];
    for (const [slot, view] of [...this.views].sort((a, b) => a[0] - b[0])) {
      const wc = view.webContents;
      const video = wc.isDestroyed() ? null : await Promise.race([
        wc.executeJavaScript(script, true).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)),
      ]);
      const { width, height } = view.getBounds();
      stats.push({ slot, tile: `${width}x${height}`, video });
    }
    return stats;
  }

  // ------------------------------------------------------------------ location

  /**
   * Chromium on Linux has no location source, so the wall tells each page where it is
   * through the DevTools protocol's location override (the same thing Chrome's
   * "Sensors" panel does). Null turns location off: pages are refused permission.
   */
  setLocation(location) {
    this.location = location;
    for (const view of this.views.values()) this.applyLocation(view.webContents);
    for (const win of BrowserWindow.getAllWindows()) {
      if (win !== this.window && win.webContents.session === this.session) this.applyLocation(win.webContents);
    }
  }

  /** Re-applies after anything that could drop the override (a crashed page restarting). */
  watchLocation(wc) {
    wc.on('did-start-navigation', (_e, _url, _inPage, isMainFrame) => { if (isMainFrame) this.applyLocation(wc); });
    wc.on('render-process-gone', () => setTimeout(() => this.applyLocation(wc), 0));
    this.applyLocation(wc);
  }

  applyLocation(wc) {
    if (!wc || wc.isDestroyed()) return;
    const dbg = wc.debugger;
    try {
      if (!this.location) {
        if (dbg.isAttached()) dbg.sendCommand('Emulation.clearGeolocationOverride').catch(() => {});
        return;
      }
      if (!dbg.isAttached()) dbg.attach('1.3');
      const { latitude, longitude, accuracy } = this.location;
      dbg.sendCommand('Emulation.setGeolocationOverride', { latitude, longitude, accuracy }).catch(() => {});
    } catch (_) {
      // Already attached elsewhere (someone opened DevTools) or the page is closing.
    }
  }

  // ------------------------------------------------------------------ status message

  createOverlay() {
    this.overlay = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    this.overlay.setBackgroundColor('#00000000');
    this.overlay.webContents.loadFile(path.join(__dirname, 'ui', 'overlay.html'));
    this.overlay.setVisible(false);
    this.window.contentView.addChildView(this.overlay);
  }

  showOverlay(message, level, big, ms) {
    if (!this.overlay || this.overlay.webContents.isDestroyed()) return;
    clearTimeout(this.overlayTimer);
    this.overlay.webContents
      .executeJavaScript(`window.setMessage(${JSON.stringify(String(message))}, ${JSON.stringify(level)}, ${Boolean(big)})`, true)
      .catch(() => {});
    this.overlay.setVisible(true);
    this.restack();
    this.applyBounds();
    if (ms) this.overlayTimer = setTimeout(() => { if (!this.overlayPinned) this.overlay?.setVisible(false); }, ms);
  }

  /** '' clears the message; warnings stay up until cleared. */
  status(message, level = 'info') {
    if (!message) {
      clearTimeout(this.overlayTimer);
      if (!this.overlayPinned) this.overlay?.setVisible(false);
      return;
    }
    this.showOverlay(message, level, false, level === 'info' ? 8000 : 0);
  }

  identify(message) { this.showOverlay(message, 'info', true, 4000); }

  /** F11: keep the status line on screen, or hide it. */
  toggleOverlay(message) {
    this.overlayPinned = !this.overlayPinned;
    if (this.overlayPinned) this.showOverlay(message, 'info', false, 0);
    else this.overlay?.setVisible(false);
  }
}

module.exports = { PLAYER_CHECK_SCRIPT, WallWindow, PARTITION };
