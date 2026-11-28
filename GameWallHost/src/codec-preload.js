// Runs in every screen's page before the site's own scripts.
//
// This Electron build answers "yes" when a site asks whether it can play Dolby Digital
// audio (AC-3 / E-AC-3), but on Linux it has no decoder for it. Live TV players (Hulu,
// ESPN/Disney+) then pick the Dolby track and fail with "audio decoder initialization
// failed" (Hulu RUNUNK13, Disney+ error 28), often mid-game when the feed switches to
// 5.1 sound. Answering "no" for Dolby makes them choose the normal AAC track instead.
// Windows decodes Dolby itself, so this is only installed on Linux (see wall-window.js).
const { contextBridge } = require('electron');

contextBridge.executeInMainWorld({
  func: () => {
    const DOLBY = /\b(ec-3|ac-3|ec\+3|ac-4|mp4a\.a5|mp4a\.a6)\b/i;
    const isDolby = type => typeof type === 'string' && DOLBY.test(type);

    for (const MS of [window.MediaSource, window.ManagedMediaSource, window.WebKitMediaSource]) {
      if (!MS || typeof MS.isTypeSupported !== 'function') continue;
      const original = MS.isTypeSupported.bind(MS);
      MS.isTypeSupported = type => (isDolby(type) ? false : original(type));
    }

    const canPlayType = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (type) {
      return isDolby(type) ? '' : canPlayType.call(this, type);
    };

    const caps = navigator.mediaCapabilities;
    if (caps && typeof caps.decodingInfo === 'function') {
      const decodingInfo = caps.decodingInfo.bind(caps);
      caps.decodingInfo = config => (isDolby(config?.audio?.contentType)
        ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false })
        : decodingInfo(config));
    }

    // DRM players also list the audio formats they want when asking for Widevine.
    if (typeof navigator.requestMediaKeySystemAccess === 'function') {
      const request = navigator.requestMediaKeySystemAccess.bind(navigator);
      navigator.requestMediaKeySystemAccess = (keySystem, configs) => request(keySystem,
        Array.isArray(configs) ? configs.map(c => (c && Array.isArray(c.audioCapabilities)
          ? { ...c, audioCapabilities: c.audioCapabilities.filter(a => !isDolby(a?.contentType)) }
          : c)) : configs);
    }
  },
});
