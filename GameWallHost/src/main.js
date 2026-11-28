'use strict';
// GameWall wall software (Linux / Windows). Sits in the tray with the wall hidden until
// a remote sends something to show. Only one copy runs: starting it again just brings
// the wall up.
//
//   --background    start hidden in the tray (how it starts at sign-in)
//   --windowed      show the wall in a normal window instead of full screen (testing)
//   --no-cloud      don't connect to the cloud relay (testing)
//   --data-dir=DIR  keep settings and logins in DIR instead of the usual place
//   --no-first-run  skip the first-run welcome (autostart entry, pairing window) (testing)

const fs = require('fs');
const os = require('os');
const path = require('path');
const electron = require('electron');
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, safeStorage, screen, shell, Notification } = electron;

const { AgentStore } = require('./store');
const { SharedStore } = require('./shared-store');
const { CloudBridge, CloudConfig } = require('./cloud-bridge');
const { ScheduleSource, createRemoteServer, CommandServer, gamewall } = require('./servers');
const { WallCore } = require('./wall-core');
const { WallWindow } = require('./wall-window');
const { Hub } = require('./hub');
const { trayIconPng } = require('./icon');
const autostart = require('./autostart');
const location = require('./location');

const args = process.argv.slice(1);
const flag = name => args.includes(`--${name}`);
const option = name => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');

const WS_PORT = Number(process.env.GAMEWALL_WS_PORT) || 5000;
const HTTP_PORT = Number(process.env.GAMEWALL_HTTP_PORT) || 5050;

app.setName('GameWall');
if (option('data-dir')) app.setPath('userData', path.resolve(option('data-dir')));

// ---- Chromium switches: must be set before the app is ready ----------------------
// Streams start without a click, and video is decoded by the graphics card rather
// than the CPU. With 8 streams that is the difference between a smooth wall and a
// laptop at 100% CPU. On Linux this means VA-API (Intel/AMD); the feature names below
// are Chromium's and are harmless on systems where they don't apply.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
// Zero-copy hands decoded frames straight to the screen. Under X11 on Linux (how the
// wall runs on a Wayland desktop, see gamewall.sh) it crashes the graphics process on
// Intel Xe graphics, so it is used on Wayland and Windows only.
const onX11 = process.platform === 'linux'
  && (app.commandLine.getSwitchValue('ozone-platform') === 'x11' || !process.env.WAYLAND_DISPLAY);
if (!onX11) app.commandLine.appendSwitch('enable-zero-copy');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', [
    'AcceleratedVideoDecodeLinuxGL', ...(onX11 ? [] : ['AcceleratedVideoDecodeLinuxZeroCopyGL']),
    'VaapiVideoDecoder', 'VaapiIgnoreDriverChecks',
  ].join(','));
  // Which display system (X11 or Wayland) is chosen by gamewall.sh on the command line:
  // Chromium reads it before this file runs, so setting it here would be too late.
}

const logPath = () => path.join(app.getPath('userData'), 'errors.log');
function logError(where, err) {
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) fs.renameSync(file, file + '.old');
    fs.appendFileSync(file, `${new Date().toISOString()} [${where}] ${err?.stack || err}\n\n`);
  } catch (_) {
    // Logging must never be the thing that takes the wall down.
  }
}
// The wall runs unattended through a game: log a stray error and keep going.
process.on('uncaughtException', err => logError('Uncaught', err));
process.on('unhandledRejection', err => logError('Unhandled promise', err));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(start).catch(err => {
    logError('Startup', err);
    dialog.showErrorBox('GameWall could not start', String(err?.message || err));
    app.quit();
  });
}

async function start() {
  // Widevine-enabled Electron builds (castlabs) expose `components`; wait for the DRM
  // module so protected streams can play. Standard Electron has no such module.
  if (electron.components) {
    try { await electron.components.whenReady(); } catch (err) { logError('Widevine', err); }
  }

  const store = new AgentStore(app.getPath('userData'), safeStorage);
  if (!option('data-dir')) { try { autostart.refresh(); } catch (err) { logError('Autostart', err); } }
  const settings = store.settings;
  const shared = new SharedStore(path.join(app.getPath('userData'), 'shared.json'));
  const schedule = new ScheduleSource();
  const server = new CommandServer();
  const bridge = flag('no-cloud') ? null : new CloudBridge(store);
  const wallWindow = new WallWindow({ windowed: flag('windowed') });
  wallWindow.log = (where, message) => logError(where, message);

  const core = new WallCore(wallWindow, {
    deviceName: settings.deviceName,
    hostInfo: { version: CloudConfig.agentVersion, platform: process.platform, planner: true, shared: true },
    onSessionChange: () => refreshStatus(),
  });
  wallWindow.core = core;
  if (Number.isInteger(settings.monitor) && settings.monitor < screen.getAllDisplays().length) {
    core.monitor = settings.monitor;
    wallWindow.monitorIndex = settings.monitor;
  } else {
    core.monitor = wallWindow.primaryIndex();
  }

  const hub = new Hub({ core, shared, server, bridge, schedule, networks: gamewall.networksData, log: logError });

  // ---- local remote: page on :5050, command socket on :5000 ----
  const bindHost = settings.lanRemote ? '0.0.0.0' : '127.0.0.1';
  let localRemoteText = '';
  try {
    await server.start(WS_PORT, bindHost);
    await new Promise((resolve, reject) => {
      const http = createRemoteServer(schedule);
      http.once('error', reject);
      http.listen(HTTP_PORT, bindHost, resolve);
    });
    localRemoteText = settings.lanRemote
      ? `Wi-Fi remote: http://${lanAddress()}:${HTTP_PORT}`
      : `Local remote: http://localhost:${HTTP_PORT} (this computer only)`;
  } catch (err) {
    localRemoteText = `Local remote off: ${err.message}`;
    logError('Local remote', err);
  }

  // ---- tray ----
  let pairedPhones = -1;
  let pairWindow = null;
  let remoteWindow = null;
  let pairWelcome = '';
  const tray = new Tray(nativeImage.createFromBuffer(trayIconPng(32)));

  function statusLine() {
    const cloud = !bridge ? 'Cloud: off' : `Cloud: ${bridge.statusMessage}`;
    const phones = pairedPhones < 0 ? 'checking phone link' : pairedPhones === 0 ? 'NO PHONE PAIRED'
      : pairedPhones === 1 ? '1 phone paired' : `${pairedPhones} phones paired`;
    return bridge?.state === 'online'
      ? `Online · ${phones} · ${core.sessionActive ? 'wall showing' : 'waiting for your phone'}`
      : `${cloud} · ${phones}`;
  }

  function refreshStatus() {
    // Status events (the phone link dropping) can still arrive while GameWall quits.
    if (tray.isDestroyed()) return;
    tray.setToolTip(`GameWall · ${statusLine()}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: statusLine(), enabled: false },
      { label: localRemoteText, enabled: false },
      { type: 'separator' },
      { label: 'Show the wall', click: () => core.ensureVisible() },
      { label: 'End session (hide the wall)', click: () => core.endSession() },
      { label: 'Open the remote on this computer', click: openRemoteWindow },
      { label: 'Run test mode (8 sample clips)', click: () => core.apply({ action: 'test' }) },
      { label: 'Performance check…', click: showPerformance },
      { type: 'separator' },
      { label: `${location.describe(settings.location)}…`, click: showLocationWindow },
      { type: 'separator' },
      { label: 'Pair a phone…', enabled: Boolean(bridge), click: () => showPairWindow('') },
      { label: 'Check phone link…', enabled: Boolean(bridge), click: showPairedPhones },
      { label: 'Forget all phones', enabled: Boolean(bridge), click: forgetPhones },
      { type: 'separator' },
      {
        label: 'Start when I sign in', type: 'checkbox', checked: autostart.isEnabled(),
        click: item => { try { autostart.setEnabled(item.checked); } catch (err) { logError('Autostart', err); } refreshStatus(); },
      },
      {
        label: 'Allow Wi-Fi remote (other devices on this network, less secure)', type: 'checkbox', checked: settings.lanRemote,
        click: item => setLanRemote(item.checked),
      },
      { type: 'separator' },
      { label: 'Quit GameWall', click: quit },
    ]));
  }
  tray.on('click', () => core.ensureVisible());

  function notify(title, body) {
    try { if (Notification.isSupported()) new Notification({ title, body }).show(); } catch (_) {}
  }

  function openRemoteWindow() {
    if (remoteWindow && !remoteWindow.isDestroyed()) { remoteWindow.focus(); return; }
    remoteWindow = new BrowserWindow({
      width: 1280, height: 860, title: 'GameWall Remote', autoHideMenuBar: true, backgroundColor: '#0e1014',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    remoteWindow.loadURL(`http://127.0.0.1:${HTTP_PORT}/`);
    // Links to other sites open in the normal browser, not inside the remote.
    remoteWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  }

  function showPairWindow(welcome) {
    if (!bridge) return;
    pairWelcome = welcome || '';
    if (pairWindow && !pairWindow.isDestroyed()) { pairWindow.focus(); return; }
    pairWindow = new BrowserWindow({
      width: 520, height: welcome ? 470 : 400, resizable: false, title: 'Pair your phone with GameWall',
      autoHideMenuBar: true, backgroundColor: '#14161a',
      webPreferences: {
        preload: path.join(__dirname, 'ui', 'pair-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      },
    });
    pairWindow.setMenu(null);
    pairWindow.loadFile(path.join(__dirname, 'ui', 'pair.html'));
    pairWindow.on('closed', () => { pairWindow = null; });
  }
  ipcMain.handle('pair:code', () => bridge.requestPairingCode());
  ipcMain.handle('pair:welcome', () => pairWelcome);

  async function refreshPairing(autoShow) {
    if (!bridge) return;
    try {
      pairedPhones = (await bridge.getPairedPhones()).length;
    } catch (_) {
      // Offline or server unreachable: keep the last known count.
      if (pairedPhones < 0 && autoShow)
        showPairWindow("Couldn't check whether a phone is paired yet. If the code below doesn't load, check the internet connection.");
      refreshStatus();
      return;
    }
    refreshStatus();
    if (!autoShow) return;
    if (pairedPhones === 0) showPairWindow('No phone is paired with this computer. Enter the code below in GameDay → Wall to link your phone.');
    else notify('GameWall is ready', `${pairedPhones} phone(s) paired. Start the wall from GameDay.`);
  }

  async function showPairedPhones() {
    try {
      const phones = await bridge.getPairedPhones();
      pairedPhones = phones.length;
      refreshStatus();
      const recent = bridge.getClientNames();
      dialog.showMessageBox({
        type: phones.length ? 'info' : 'warning', title: 'Phone link', buttons: ['OK'],
        message: bridge.state === 'online' ? 'This computer is ONLINE (reachable from your phone)' : `This computer is OFFLINE: ${bridge.statusMessage}`,
        detail: [
          phones.length ? 'Paired phones:\n  ' + phones.join('\n  ') : 'Paired phones: NONE. Use "Pair a phone…" in the tray menu to get a code.',
          recent.length ? 'Phones heard from recently:\n  ' + recent.join('\n  ') : 'Phones heard from recently: none (open GameDay → Wall on the phone to check in)',
        ].join('\n\n'),
      });
    } catch (err) {
      dialog.showMessageBox({ type: 'warning', title: 'Phone link', message: String(err.message || err), buttons: ['OK'] });
    }
  }

  async function forgetPhones() {
    const { response } = await dialog.showMessageBox({
      type: 'question', title: 'Forget all phones', buttons: ['Unpair every phone', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'Unpair every phone from this computer?',
      detail: 'Each phone will need a new code to control the wall again.',
    });
    if (response !== 0) return;
    try {
      await bridge.forgetAllPhones();
      pairedPhones = 0;
      refreshStatus();
      notify('Phones forgotten', 'Pair again from the tray menu when you need to.');
    } catch (err) {
      dialog.showMessageBox({ type: 'warning', title: 'Forget all phones', message: String(err.message || err), buttons: ['OK'] });
    }
  }

  /** Is the graphics card doing the video work, and is any screen dropping frames? */
  async function performanceReport() {
    const gpu = app.getGPUFeatureStatus();
    const cpu = {};
    for (const metric of app.getAppMetrics()) {
      const kind = metric.type === 'Tab' ? 'Screens' : metric.type;
      cpu[kind] = (cpu[kind] || 0) + metric.cpu.percentCPUUsage;
    }
    const screens = (await wallWindow.videoStats()).map(({ slot, tile, video }) => {
      if (!video) return `Screen ${slot + 1} (${tile}): no video found on the page`;
      const dropped = video.frames ? ((100 * video.dropped) / video.frames).toFixed(1) : '0.0';
      return `Screen ${slot + 1} (${tile}): ${video.width}x${video.height} video, ${dropped}% of ${video.frames} frames dropped${video.paused ? ', PAUSED' : ''}`;
    });
    return [
      `Link to phones: ${bridge ? bridge.statusMessage : 'off'}   ${localRemoteText}`,
      `Video decoding: ${gpu.video_decode || 'unknown'}   Compositing: ${gpu.gpu_compositing || 'unknown'}   Rasterization: ${gpu.rasterization || 'unknown'}`,
      `CPU use (% of the whole processor): ${Object.entries(cpu).map(([kind, pct]) => `${kind} ${pct.toFixed(0)}`).join(' · ')}`,
      '',
      ...(screens.length ? screens : ['No screens are playing. Start some games (or test mode) and check again.']),
    ].join('\n');
  }

  async function showPerformance() {
    const report = await performanceReport();
    fs.writeFileSync(path.join(app.getPath('userData'), 'performance.txt'), `${new Date().toISOString()}\n${report}\n`);
    dialog.showMessageBox({
      type: 'info', title: 'GameWall performance', buttons: ['OK'], message: 'How the wall is coping right now',
      detail: report + '\n\n"enabled" video decoding means the graphics card is doing the work. A screen dropping more than a few percent of its frames is struggling.',
    });
  }

  // ---- location for streaming services (see location.js) ----
  // settings.location = { mode: 'auto' | 'manual' | 'off', latitude, longitude, accuracy, updatedAt }
  settings.location = { mode: 'auto', ...(settings.location || {}) };
  let locationWindow = null;
  let detecting = null;

  function currentLocation() {
    const s = settings.location;
    return s.mode === 'off' ? null : location.validLocation(s.latitude, s.longitude, s.accuracy);
  }

  function useLocation() {
    wallWindow.setLocation(currentLocation());
    refreshStatus();
  }

  /** Asks the computer where it is (automatic mode). Keeps the last answer if there is none now. */
  function detectLocation() {
    detecting ??= location.detect().then(found => {
      detecting = null;
      if (!found || settings.location.mode !== 'auto') return Boolean(found);
      Object.assign(settings.location, found, { updatedAt: new Date().toISOString() });
      store.save();
      useLocation();
      return true;
    });
    return detecting;
  }

  function locationState() {
    const s = settings.location;
    return { mode: s.mode, latitude: s.latitude ?? null, longitude: s.longitude ?? null, summary: location.describe(s).replace(/^Location for streaming: /, '') };
  }

  function showLocationWindow() {
    if (locationWindow && !locationWindow.isDestroyed()) { locationWindow.focus(); return; }
    locationWindow = new BrowserWindow({
      width: 560, height: 560, resizable: false, title: 'Location for streaming services',
      autoHideMenuBar: true, backgroundColor: '#14161a',
      webPreferences: {
        preload: path.join(__dirname, 'ui', 'location-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      },
    });
    locationWindow.setMenu(null);
    locationWindow.loadFile(path.join(__dirname, 'ui', 'location.html'));
    locationWindow.on('closed', () => { locationWindow = null; });
  }

  ipcMain.handle('location:get', () => locationState());
  ipcMain.handle('location:save', async (_event, choice) => {
    const mode = ['auto', 'manual', 'off'].includes(choice?.mode) ? choice.mode : 'auto';
    if (mode === 'manual') {
      const typed = location.parseTyped(choice.coords);
      if (!typed) return { error: 'That isn’t a location. Paste coordinates like 33.7490, -84.3880, or a Google Maps link.', state: locationState() };
      settings.location = { mode, ...typed, updatedAt: new Date().toISOString() };
    } else if (mode === 'auto') {
      // Switching from a typed location: forget it, so it isn't mistaken for a detected one.
      if (settings.location.mode !== 'auto') settings.location = { mode };
      if (!(await detectLocation()) && !currentLocation()) {
        store.save();
        useLocation();
        return { error: 'This computer’s location service didn’t give a location. Check that Location Services are on in System Settings, or type your location.', state: locationState() };
      }
    } else {
      settings.location = { mode };
    }
    store.save();
    useLocation();
    return { state: locationState() };
  });

  function setLanRemote(enabled) {
    settings.lanRemote = enabled;
    store.save();
    dialog.showMessageBox({
      type: 'info', title: 'Wi-Fi remote', buttons: ['OK'],
      message: enabled ? 'The Wi-Fi remote will be allowed after you restart GameWall.' : 'The Wi-Fi remote will be turned off after you restart GameWall.',
      detail: enabled ? 'Anyone on the same Wi-Fi can then control the wall, so only use it on your home network.' : '',
    });
  }

  function quit() {
    hub.stop();
    bridge?.dispose();
    server.stop();
    wallWindow.destroy();
    tray.destroy();
    app.quit();
  }

  // ---- wall keyboard shortcuts (only when no screen has the keyboard) ----
  wallWindow.onKey = key => {
    if (key === 'F5') core.apply({ action: 'test' });
    else if (key === 'Escape') core.endSession();
    else if (key === 'F11') wallWindow.toggleOverlay(`${settings.deviceName} · ${statusLine()} · ${localRemoteText}`);
  };

  // ---- remember the chosen monitor; follow monitors being plugged in and out ----
  const moveToMonitor = core.moveToMonitor.bind(core);
  core.moveToMonitor = index => {
    moveToMonitor(index);
    if (settings.monitor !== core.monitor) { settings.monitor = core.monitor; store.save(); }
  };
  let displayTimer = null;
  let lastDisplayCount = screen.getAllDisplays().length;
  const displaysChanged = () => {
    // A TV or projector connecting fires several events in a row; act once it settles.
    clearTimeout(displayTimer);
    displayTimer = setTimeout(() => {
      core.onDisplaysChanged();
      const count = screen.getAllDisplays().length;
      if (count > 1 && count > lastDisplayCount && !core.sessionActive)
        notify('Display connected', `${count} screens found. Start the wall from GameDay on your phone.`);
      lastDisplayCount = count;
    }, 1500);
  };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
  screen.on('display-metrics-changed', displaysChanged);

  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' && details.reason !== 'clean-exit') {
      logError('GPU process', `${details.reason} (exit ${details.exitCode})`);
      core.onGpuCrash();
    }
  });
  app.on('second-instance', () => core.ensureVisible());
  // Logging out, shutting down or a plain `kill` quits for real: without this the wall
  // window treats the quit like Alt+F4 (ends the session, stays running) and blocks it.
  app.on('before-quit', () => { wallWindow.quitting = true; });
  process.on('SIGTERM', () => app.quit());
  app.on('window-all-closed', () => { /* stay in the tray */ });

  // Testing: GAMEWALL_PERF_FILE=path writes the performance report there every 10 s.
  if (process.env.GAMEWALL_PERF_FILE) {
    setInterval(async () => {
      try { fs.writeFileSync(process.env.GAMEWALL_PERF_FILE, await performanceReport()); } catch (err) { logError('Perf', err); }
    }, 10_000).unref();
  }

  // Testing: GAMEWALL_PAIR_CODE_FILE=path writes a pairing code there once online.
  if (bridge && process.env.GAMEWALL_PAIR_CODE_FILE) {
    bridge.once('online', async () => {
      try { fs.writeFileSync(process.env.GAMEWALL_PAIR_CODE_FILE, (await bridge.requestPairingCode()).code, { mode: 0o600 }); }
      catch (err) { logError('Pair code file', err); }
    });
  }

  if (bridge) {
    bridge.on('status', refreshStatus);
    bridge.on('paired', name => {
      notify('Phone paired', `${name} can now control GameWall.`);
      pairWindow?.webContents.send('pair:paired', name);
      refreshPairing(false);
    });
    bridge.start();
    setInterval(() => refreshPairing(false), 60_000).unref();
  }
  hub.start();
  useLocation(); // the last known location straight away
  if (settings.location.mode === 'auto') detectLocation();
  setInterval(() => { if (settings.location.mode === 'auto') detectLocation(); }, 6 * 3600_000).unref();
  refreshStatus();

  if (flag('no-first-run')) {
    // Testing: no autostart entry, no pairing window.
  } else if (!settings.firstRunDone) {
    settings.firstRunDone = true;
    store.save();
    try { autostart.setEnabled(true); autostart.installLauncher(); } catch (err) { logError('Autostart', err); }
    refreshStatus();
    showPairWindow('Welcome to GameWall. It will now start quietly when you sign in and wait in the tray '
      + '(turn that off from the tray icon). Pair your phone once and you can start the wall from anywhere.');
  } else {
    refreshPairing(true);
  }

  if (!flag('background')) core.ensureVisible();
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const net of list || [])
      if (net.family === 'IPv4' && !net.internal) return net.address;
  return '127.0.0.1';
}
