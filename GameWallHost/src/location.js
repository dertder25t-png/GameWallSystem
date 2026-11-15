'use strict';
// Where the wall is, for streaming services that check the viewer's location before
// they play (local channels, blackouts: YouTube TV, Hulu + Live TV, Fubo...).
//
// Chromium on Linux has no location source of its own, so pages asking for it get an
// error and those services refuse to play. The wall gives every screen one location:
//   auto    asked from the computer's location service (GeoClue on Linux)
//   manual  typed in once by the owner
//   off     pages are told location is not allowed
// The location stays on this computer (agent.json); it is never sent to the cloud relay.

const { execFile } = require('child_process');

const DETECT_TIMEOUT_MS = 25_000;

// Talks to GeoClue over one D-Bus connection (a GeoClue client only lives as long as
// the connection that created it, so this can't be done with separate gdbus calls).
// Prints "latitude longitude accuracy_in_metres", or NO_LOCATION.
const GEOCLUE_SCRIPT = `
import sys, time
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
def call(path, iface, method, args=None, sig=None):
    return bus.call_sync('org.freedesktop.GeoClue2', path, iface, method, args,
                         GLib.VariantType(sig) if sig else None, 0, 20000, None)
props = 'org.freedesktop.DBus.Properties'
client = call('/org/freedesktop/GeoClue2/Manager', 'org.freedesktop.GeoClue2.Manager', 'GetClient', None, '(o)').unpack()[0]
call(client, props, 'Set', GLib.Variant('(ssv)', ('org.freedesktop.GeoClue2.Client', 'DesktopId', GLib.Variant('s', 'gamewall'))))
call(client, props, 'Set', GLib.Variant('(ssv)', ('org.freedesktop.GeoClue2.Client', 'RequestedAccuracyLevel', GLib.Variant('u', 4))))
call(client, 'org.freedesktop.GeoClue2.Client', 'Start')
loc = '/'
for _ in range(40):
    loc = call(client, props, 'Get', GLib.Variant('(ss)', ('org.freedesktop.GeoClue2.Client', 'Location')), '(v)').unpack()[0]
    if loc != '/':
        break
    time.sleep(0.5)
if loc == '/':
    print('NO_LOCATION')
    sys.exit(2)
get = lambda p: call(loc, props, 'Get', GLib.Variant('(ss)', ('org.freedesktop.GeoClue2.Location', p)), '(v)').unpack()[0]
print('%.6f %.6f %.0f' % (get('Latitude'), get('Longitude'), get('Accuracy')))
try:
    call(client, 'org.freedesktop.GeoClue2.Client', 'Stop')
except Exception:
    pass
`;

/** A usable { latitude, longitude, accuracy }, or null. Accuracy is in metres. */
function validLocation(latitude, longitude, accuracy = 1000) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (lat === 0 && lon === 0) return null; // what broken location sources report
  const acc = Number(accuracy);
  return { latitude: lat, longitude: lon, accuracy: Number.isFinite(acc) && acc > 0 ? Math.min(acc, 500_000) : 1000 };
}

/** Parses the helper's output line. */
function parseDetected(output) {
  const [lat, lon, acc] = String(output || '').trim().split(/\s+/);
  return validLocation(lat, lon, acc);
}

/**
 * Accepts what someone typed or pasted: "33.7490, -84.3880", "33.7490 -84.3880", or a
 * map link containing "@33.7490,-84.3880" (Google Maps) or "?ll=" / "q=" coordinates.
 */
function parseTyped(text) {
  const s = String(text || '').trim();
  const fromLink = s.match(/[@=](-?\d{1,3}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)/);
  const plain = s.match(/^(-?\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  const m = fromLink || plain;
  return m ? validLocation(m[1], m[2], 100) : null;
}

/** Asks the computer's location service. Resolves null when there isn't one or it has no answer. */
function detect() {
  if (process.platform !== 'linux') return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('python3', ['-I', '-c', GEOCLUE_SCRIPT], { timeout: DETECT_TIMEOUT_MS }, (err, stdout) => {
      resolve(err ? null : parseDetected(stdout));
    });
  });
}

/** One line for the tray menu. */
function describe(setting) {
  const mode = setting?.mode || 'auto';
  if (mode === 'off') return 'Location for streaming: off';
  const loc = validLocation(setting?.latitude, setting?.longitude, setting?.accuracy);
  if (!loc) return mode === 'manual' ? 'Location for streaming: not set' : 'Location for streaming: looking…';
  if (mode === 'manual') return 'Location for streaming: set by hand';
  const km = loc.accuracy / 1000;
  return `Location for streaming: automatic (within ${km < 1 ? '1' : Math.round(km)} km)`;
}

module.exports = { detect, validLocation, parseDetected, parseTyped, describe };
