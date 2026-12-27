/**
 * Zero-dependency iOS AirDrop emblem PNG & ICO generator using Node built-in zlib.
 * Renders the iconic concentric open-bottom arcs + center dot inside a crisp rounded square.
 */
const zlib = require('node:zlib');

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sdRoundBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Signed distance to a circular arc centered at (0,0) with radius `rad`, half-thickness `thick`,
 * open at the bottom wedge |angle_from_down| < gapHalfAngle (in radians).
 * Includes smooth rounded endcaps at the open ends, matching iOS AirDrop!
 */
function sdOpenRing(px, py, rad, thick, gapHalfAngle) {
  // Angle measured from straight down (+Y axis), symmetric in X
  const ax = Math.abs(px);
  const angFromDown = Math.atan2(ax, py); // 0 = straight down, PI = straight up
  if (angFromDown >= gapHalfAngle) {
    return Math.abs(Math.hypot(px, py) - rad) - thick;
  }
  // Distance to the rounded cap at angle = gapHalfAngle
  const cx = Math.sin(gapHalfAngle) * rad;
  const cy = Math.cos(gapHalfAngle) * rad;
  return Math.hypot(ax - cx, py - cy) - thick;
}

function renderIconPng(size = 256, opts = {}) {
  const fullBleed = Boolean(opts.fullBleed);
  const raw = Buffer.alloc(size * (1 + size * 4));
  const half = size / 2;
  const aa = 2.1 / size;

  // Concentric iOS AirDrop geometry (slightly raised center so open bottom sits balanced)
  const cyOff = 0.03;
  const gap = (40 * Math.PI) / 180; // 80° bottom wedge cutout (classic AirDrop silhouette)
  const thick = 0.056;
  const rings = [0.27, 0.45, 0.63];

  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    const ny = (y + 0.5 - half) / half;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5 - half) / half;
      const pOff = rowOff + 1 + x * 4;

      let boxAlpha = 1;
      let dBox = -1;
      if (!fullBleed) {
        dBox = sdRoundBox(nx, ny, 0.90, 0.90, 0.41);
        boxAlpha = 1 - smoothstep(-aa, aa, dBox);
        if (boxAlpha <= 0.001) {
          raw[pOff] = raw[pOff + 1] = raw[pOff + 2] = raw[pOff + 3] = 0;
          continue;
        }
      }

      // Clean luminous pearl-white iOS icon surface
      const bgGrad = clamp((ny + 1) / 2, 0, 1);
      let r = 252 - 10 * bgGrad;
      let g = 253 - 8 * bgGrad;
      let b = 255 - 3 * bgGrad;

      // Subtle inner edge shadow only for transparent-corner Windows icons
      if (!fullBleed) {
        const edge = smoothstep(0.05, 0.0, Math.abs(dBox + 0.01));
        r -= 14 * edge;
        g -= 12 * edge;
        b -= 8 * edge;
      }

      // iOS AirDrop concentric open arcs + solid center dot
      const px = nx;
      const py = ny - cyOff;
      let dGlyph = Math.hypot(px, py) - 0.105; // solid center dot
      for (let i = 0; i < rings.length; i++) {
        const dR = sdOpenRing(px, py, rings[i], thick, gap);
        if (dR < dGlyph) dGlyph = dR;
      }

      const glyphMask = 1 - smoothstep(-aa, aa, dGlyph);
      if (glyphMask > 0) {
        // Apple signature AirDrop blue gradient (#0a84ff -> #0066ff -> #22b8ff)
        const bt = clamp((ny + 0.75) / 1.5, 0, 1);
        const ar = 16 - 16 * bt;
        const ag = 162 - 52 * bt;
        const ab = 255;
        r = r * (1 - glyphMask) + ar * glyphMask;
        g = g * (1 - glyphMask) + ag * glyphMask;
        b = b * (1 - glyphMask) + ab * glyphMask;
      }

      raw[pOff] = clamp(Math.round(r), 0, 255);
      raw[pOff + 1] = clamp(Math.round(g), 0, 255);
      raw[pOff + 2] = clamp(Math.round(b), 0, 255);
      raw[pOff + 3] = clamp(Math.round(boxAlpha * 255), 0, 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngToIco(pngBuf, size = 256) {
  const dim = size >= 256 ? 0 : size;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = dim;
  entry[1] = dim;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

module.exports = { renderIconPng, pngToIco };
