'use strict';
// Draws the tray icon (a 2x2 grid of screens) as a PNG, so the app ships no image files.

const zlib = require('zlib');

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** @returns Buffer holding a size x size RGBA PNG. */
function trayIconPng(size = 32) {
  const rows = [];
  const pad = Math.round(size * 0.09);
  const gap = Math.max(1, Math.round(size * 0.07));
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4); // first byte: filter type 0
    for (let x = 0; x < size; x++) {
      const inside = x >= pad && x < size - pad && y >= pad && y < size - pad;
      const inGap = Math.abs(x + 0.5 - half) < gap / 2 || Math.abs(y + 0.5 - half) < gap / 2;
      if (!inside || inGap) continue; // transparent
      const live = x < half && y < half; // top-left tile highlighted
      row.set(live ? [0x3d, 0xd6, 0x8c, 0xff] : [0xe9, 0xec, 0xf1, 0xff], 1 + x * 4);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { trayIconPng };
