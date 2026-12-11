#!/usr/bin/env bash
# GameWall wall software launcher (Linux).
#   ./gamewall.sh               start GameWall and show the wall
#   ./gamewall.sh --background  start hidden in the tray (how it starts at sign-in)
#   ./gamewall.sh --windowed    show the wall in a normal window (for testing)
# The first run installs what it needs (about 1 minute, needs internet).
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/GameWallHost"

if ! command -v npm >/dev/null 2>&1; then
  echo "GameWall needs Node.js 20 or newer (https://nodejs.org). Install it, then run this again." >&2
  exit 1
fi

# Install on first run, and again whenever package.json changes.
if [ ! -x node_modules/.bin/electron ] || [ package.json -nt node_modules/.package-lock.json ]; then
  echo "Setting up GameWall (first run or after an update)..."
  npm install --no-fund --no-audit
fi

# Started from inside another Electron app (for example a terminal built into one),
# these variables make Chromium think it is that app. The Widevine-enabled Electron
# build then crashes at start-up, so never pass them on.
unset CHROME_DESKTOP ELECTRON_PA_APP_NAME

# GAMEWALL_OZONE=x11 or =wayland picks the display system (Chromium needs it on the
# command line). Default on a Wayland desktop: Wayland, where hardware video decoding
# works best; the Widevine Electron build would otherwise pick X11 by itself. On KDE
# the wall moves between monitors through KDE's window manager; on other Wayland
# desktops, use GAMEWALL_OZONE=x11 for that.
ozone="${GAMEWALL_OZONE:-}"
if [ -z "$ozone" ] && [ -n "${WAYLAND_DISPLAY:-}" ]; then ozone=wayland; fi

# Run the Electron binary itself, not the npm wrapper: the wrapper is a Node process
# that stays alive (~50 MB) only to relay signals to Electron.
exec node_modules/electron/dist/electron ${ozone:+--ozone-platform="$ozone"} . "$@"
