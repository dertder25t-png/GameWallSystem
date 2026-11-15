# GameWall Host — the wall software (Linux and Windows)

One program that draws the wall, runs the Day Planner and serves the local remote.
It replaces the Windows-only pair `GameWallDisplayHost` (WPF + WebView2) and
`GameWallControlServer` (ASP.NET), which are kept in the repo for reference.

## Run it

```bash
./gamewall.sh
```

from the repo root. The first run installs its dependencies (about a minute), shows a
6-digit pairing code, adds GameWall to the application menu and sets it to start
quietly at sign-in (tray icon → *Start when I sign in* turns that off).

Needs Node.js 20 or newer. Tested on Ubuntu 26.04 (KDE, Wayland, Intel Arc graphics).

| Flag | What it does |
| --- | --- |
| `--background` | Start hidden in the tray |
| `--windowed` | Wall in a normal window instead of full screen (testing) |
| `--no-cloud` | Don't connect to the phone relay (testing) |
| `--no-first-run` | Skip the first-run welcome (testing) |
| `--data-dir=DIR` | Keep settings and logins somewhere else (testing) |

For a second copy while your real wall is running, also set `GAMEWALL_WS_PORT` and
`GAMEWALL_HTTP_PORT` (e.g. 5100 / 5150); otherwise it can't open its ports.

Settings, logins and logs live in `~/.config/GameWall` (`errors.log`, `performance.txt`).

## Tray menu

Show the wall · End session · Open the remote on this computer · Run test mode ·
Performance check · Location for streaming · Pair a phone · Check phone link · Forget all phones ·
Start when I sign in · Allow Wi-Fi remote · Quit.

*Performance check* says whether the graphics card is decoding video and how many
frames each screen is dropping.

## Protected streams (Hulu, YouTube TV, ESPN, Fubo, Peacock...)

These services encrypt their video with Widevine DRM, which standard Electron can't
play. GameWall uses the Widevine-enabled Electron build published by castLabs
(`electron-releases#v45.2.1+wvcus` in `package.json`); it downloads the Widevine module
itself on first start.

Start it with `./gamewall.sh`. Started from inside another Electron app's terminal (the
Claude desktop app, VS Code), Chromium inherits that app's identity (`CHROME_DESKTOP`)
and this build crashes at start-up; the launcher clears those variables.

## Moving the wall to another monitor

The phone (or the local remote) lists the monitors this computer has; picking one moves
the wall there and fills it.

- **KDE Plasma on Wayland** (this computer): Wayland doesn't let an app place its own
  windows, so the wall asks KDE's window manager to move it (`src/kwin.js`, a short
  KWin script loaded over D-Bus).
- **X11 and Windows**: the window moves itself.
- **Other Wayland desktops (GNOME...)**: there is no way for the app to do it; the wall
  shows a message. Start with `GAMEWALL_OZONE=x11 ./gamewall.sh` to move it from the
  phone there, but note that hardware video decoding then fails on Intel Xe graphics, so
  video falls back to the processor.

`gamewall.sh` asks for Wayland explicitly on a Wayland desktop: the Widevine Electron
build otherwise picks X11 by itself. The sign-in and app-menu entries start GameWall
through `gamewall.sh` for this reason.

## Location for streaming services

Live TV services (YouTube TV, Hulu + Live TV, Fubo...) check where you are before they
play local channels. Chromium on Linux has no location source of its own, so without
help those pages get an error and refuse to play.

Every screen, and every sign-in pop-up, reports one location for the wall. Tray icon →
*Location for streaming…* chooses where it comes from:

- **Automatic** (default): asked from this computer's location service (GeoClue on
  Linux). Usually accurate to a city, refreshed at start-up and every 6 hours.
- **Set by hand**: paste coordinates (`33.7490, -84.3880`) or a Google Maps link to home.
  Use this if a service puts you in the wrong local market. Windows has no automatic
  option here, so set it by hand there.
- **Off**: pages are told location isn't allowed.

The location is stored only in `agent.json` on this computer and is never sent to the
cloud relay. It is given to pages through Chromium's DevTools location override, the
same mechanism as Chrome's *Sensors* panel.

## How it is put together

| File | Job |
| --- | --- |
| `src/main.js` | Electron start-up, tray, pairing window, wiring |
| `src/wall-window.js` | The wall window and one Chromium view per playing screen |
| `src/wall-core.js` | What is on each screen, layouts, staggered loading, crash recovery |
| `src/planner.js` | The Day Planner / Auto-Pilot (runs here, not in the remote) |
| `src/hub.js` | Connects the wall to every remote; shared settings sync |
| `src/shared-store.js` | Shared settings document (newest change per setting wins) |
| `src/cloud-bridge.js` | Link to paired phones through the Supabase `wall` relay |
| `src/servers.js` | Local remote page (:5050) and command socket (:5000) |
| `src/location.js` | Where the wall is, for services that check (see above) |
| `src/store.js`, `src/autostart.js`, `src/icon.js` | Settings + secrets, start at sign-in, tray icon |

Only `main.js`, `wall-window.js` and `autostart.js` need Electron. Everything else runs
under plain Node, which is how the tests work:

```bash
cd GameWallHost && npm test
```

## What keeps many screens smooth

- **Hardware video decoding** (VA-API on Linux) is switched on at start-up.
- **A screen's browser only exists while it is playing and visible.** Closed screens and
  screens outside the current layout are destroyed, not left idling on a blank page.
- **Streams start one after another** (0.9 s apart), whatever asked for them: a preset,
  a Day Planner slate, undo, or a layout change bringing screens back.
- **One GPU process and one login** shared by every screen; each view is exactly the
  size of its tile, so players pick a bitrate that fits.
- **Crash handling**: a hung screen is reloaded with increasing waits; after a graphics
  driver reset screens return one at a time, and after three resets in ten minutes only
  two come back automatically.

## Shared settings and the Day Planner

The Day Planner, saved custom layouts, presets, pinned teams, custom games and
subscriptions are one shared set per wall, not a private copy per browser.

- The wall keeps the working copy (`shared.json`) and merges it with a cloud copy
  (`wall_shared` table, through the relay) so paired phones can read and edit it even
  while the wall computer is off.
- Each setting carries the time it last changed. Merging keeps the newer one, so the
  wall, the cloud and every remote converge whatever order changes arrive in.
- **Only the wall runs the planner.** Remotes edit the plan and can ask for a time slot
  to be activated; opening a remote never changes what is showing.
- The planner works while a session is active (the wall is showing). It will not wake
  the wall on its own.

## Remote protocol

Unchanged from the Windows host (`navigate`, `mute`, `volume`, `close`, `clear`,
`closeAll`, `layout`, `restoreSnapshot`, `syncSlot`, `test`, `displays`, `monitor`,
`endSession`, `identify`, `wallState`), plus:

| Message | Direction | Meaning |
| --- | --- | --- |
| `{ action: 'sharedSet', key, value, origin }` | local remote → wall | Change a shared setting |
| `{ action: 'plannerActivate', blockId }` | remote → wall | Put a time slot on the wall now |
| `{ type: 'shared', doc }` / `{ type: 'shared', patch }` | wall → remotes | Shared settings (all / changed) |
| `{ type: 'notice', title, message, history }` | wall → remotes | Something the wall did on its own |
| `wallState.host` | wall → remotes | `{ version, platform, planner, shared }` |

Phones change shared settings through the relay (`shared_get`, `shared_set`) rather
than `sharedSet`.
