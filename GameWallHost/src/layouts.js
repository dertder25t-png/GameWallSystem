'use strict';
// Where each screen sits on the wall, as fractions of the wall's width and height.
// Mirrors PRESET_RECTS in the remote (GameWallControlServer/wwwroot/app.js).

const r = (x, y, width, height) => ({ x, y, width, height });
const T = 1 / 3;

const PRESETS = {
  '1': [r(0, 0, 1, 1)],
  '2': [r(0, 0, 0.5, 1), r(0.5, 0, 0.5, 1)],
  '4': [r(0, 0, 0.5, 0.5), r(0.5, 0, 0.5, 0.5), r(0, 0.5, 0.5, 0.5), r(0.5, 0.5, 0.5, 0.5)],
  '6': [r(0, 0, T, 0.5), r(T, 0, T, 0.5), r(2 * T, 0, T, 0.5), r(0, 0.5, T, 0.5), r(T, 0.5, T, 0.5), r(2 * T, 0.5, T, 0.5)],
  '8': [
    r(0, 0, 0.25, 0.5), r(0.25, 0, 0.25, 0.5), r(0.5, 0, 0.25, 0.5), r(0.75, 0, 0.25, 0.5),
    r(0, 0.5, 0.25, 0.5), r(0.25, 0.5, 0.25, 0.5), r(0.5, 0.5, 0.25, 0.5), r(0.75, 0.5, 0.25, 0.5),
  ],
  featured: [r(0, 0, 2 * T, 1), r(2 * T, 0, T, 0.25), r(2 * T, 0.25, T, 0.25), r(2 * T, 0.5, T, 0.25), r(2 * T, 0.75, T, 0.25)],
  pip: [r(0, 0, 1, 1), r(0.68, 0.68, 0.30, 0.30)],
  split3: [r(0, 0, 2 * T, 1), r(2 * T, 0, T, 0.5), r(2 * T, 0.5, T, 0.5)],
};

const ALIASES = {
  '1up': '1', '2up': '2', '3': 'split3', '3split': 'split3', '4up': '4',
  '5': 'featured', featured5: 'featured', '6up': '6', '8up': '8',
};

/** The preset's canonical name, or '4' for anything unknown. */
function canonicalName(name) {
  const key = String(name ?? '').toLowerCase();
  if (PRESETS[key]) return key;
  if (ALIASES[key]) return ALIASES[key];
  return '4';
}

function rectsFor(name) {
  return PRESETS[canonicalName(name)];
}

/**
 * Makes custom rects from a remote safe to lay out: at most 8, finite, inside the wall.
 * A missing rect keeps its screen number but gets no area.
 */
function sanitizeCustomRects(rects) {
  const unit = v => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
  return (Array.isArray(rects) ? rects : []).slice(0, 8).map(rect => {
    if (!rect || typeof rect !== 'object') return r(0, 0, 0, 0);
    const x = unit(Number(rect.x ?? rect.X));
    const y = unit(Number(rect.y ?? rect.Y));
    return {
      x, y,
      width: Math.min(unit(Number(rect.width ?? rect.Width)), 1 - x),
      height: Math.min(unit(Number(rect.height ?? rect.Height)), 1 - y),
    };
  });
}

module.exports = { PRESETS, canonicalName, rectsFor, sanitizeCustomRects };
