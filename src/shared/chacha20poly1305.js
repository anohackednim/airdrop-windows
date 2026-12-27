/**
 * Pure-JS RFC 8439 ChaCha20-Poly1305 AEAD implementation.
 * Works identically in Node.js (CommonJS) and mobile browsers (window.AeroCrypto)
 * even over local Wi-Fi HTTP where Web Crypto `crypto.subtle` is unavailable.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AeroCrypto = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);

  function load32LE(b, off) {
    return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
  }

  function store32LE(out, off, v) {
    out[off] = v & 0xff;
    out[off + 1] = (v >>> 8) & 0xff;
    out[off + 2] = (v >>> 16) & 0xff;
    out[off + 3] = (v >>> 24) & 0xff;
  }

  function rotl32(v, c) {
    return ((v << c) | (v >>> (32 - c))) >>> 0;
  }

  function chacha20Block(key, counter, nonce, out64) {
    const k0 = load32LE(key, 0),  k1 = load32LE(key, 4);
    const k2 = load32LE(key, 8),  k3 = load32LE(key, 12);
    const k4 = load32LE(key, 16), k5 = load32LE(key, 20);
    const k6 = load32LE(key, 24), k7 = load32LE(key, 28);
    const n0 = load32LE(nonce, 0), n1 = load32LE(nonce, 4), n2 = load32LE(nonce, 8);

    let x0 = SIGMA[0], x1 = SIGMA[1], x2 = SIGMA[2], x3 = SIGMA[3];
    let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
    let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
    let x12 = counter >>> 0, x13 = n0, x14 = n1, x15 = n2;

    for (let i = 0; i < 10; i++) {
      // Column rounds
      x0 = (x0 + x4) >>> 0; x12 = rotl32(x12 ^ x0, 16);
      x8 = (x8 + x12) >>> 0; x4 = rotl32(x4 ^ x8, 12);
      x0 = (x0 + x4) >>> 0; x12 = rotl32(x12 ^ x0, 8);
      x8 = (x8 + x12) >>> 0; x4 = rotl32(x4 ^ x8, 7);

      x1 = (x1 + x5) >>> 0; x13 = rotl32(x13 ^ x1, 16);
      x9 = (x9 + x13) >>> 0; x5 = rotl32(x5 ^ x9, 12);
      x1 = (x1 + x5) >>> 0; x13 = rotl32(x13 ^ x1, 8);
      x9 = (x9 + x13) >>> 0; x5 = rotl32(x5 ^ x9, 7);

      x2 = (x2 + x6) >>> 0; x14 = rotl32(x14 ^ x2, 16);
      x10 = (x10 + x14) >>> 0; x6 = rotl32(x6 ^ x10, 12);
      x2 = (x2 + x6) >>> 0; x14 = rotl32(x14 ^ x2, 8);
      x10 = (x10 + x14) >>> 0; x6 = rotl32(x6 ^ x10, 7);

      x3 = (x3 + x7) >>> 0; x15 = rotl32(x15 ^ x3, 16);
      x11 = (x11 + x15) >>> 0; x7 = rotl32(x7 ^ x11, 12);
      x3 = (x3 + x7) >>> 0; x15 = rotl32(x15 ^ x3, 8);
      x11 = (x11 + x15) >>> 0; x7 = rotl32(x7 ^ x11, 7);

      // Diagonal rounds
      x0 = (x0 + x5) >>> 0; x15 = rotl32(x15 ^ x0, 16);
      x10 = (x10 + x15) >>> 0; x5 = rotl32(x5 ^ x10, 12);
      x0 = (x0 + x5) >>> 0; x15 = rotl32(x15 ^ x0, 8);
      x10 = (x10 + x15) >>> 0; x5 = rotl32(x5 ^ x10, 7);

      x1 = (x1 + x6) >>> 0; x12 = rotl32(x12 ^ x1, 16);
      x11 = (x11 + x12) >>> 0; x6 = rotl32(x6 ^ x11, 12);
      x1 = (x1 + x6) >>> 0; x12 = rotl32(x12 ^ x1, 8);
      x11 = (x11 + x12) >>> 0; x6 = rotl32(x6 ^ x11, 7);

      x2 = (x2 + x7) >>> 0; x13 = rotl32(x13 ^ x2, 16);
      x8 = (x8 + x13) >>> 0; x7 = rotl32(x7 ^ x8, 12);
      x2 = (x2 + x7) >>> 0; x13 = rotl32(x13 ^ x2, 8);
      x8 = (x8 + x13) >>> 0; x7 = rotl32(x7 ^ x8, 7);

      x3 = (x3 + x4) >>> 0; x14 = rotl32(x14 ^ x3, 16);
      x9 = (x9 + x14) >>> 0; x4 = rotl32(x4 ^ x9, 12);
      x3 = (x3 + x4) >>> 0; x14 = rotl32(x14 ^ x3, 8);
      x9 = (x9 + x14) >>> 0; x4 = rotl32(x4 ^ x9, 7);
    }

    store32LE(out64, 0,  (x0 + SIGMA[0]) >>> 0);
    store32LE(out64, 4,  (x1 + SIGMA[1]) >>> 0);
    store32LE(out64, 8,  (x2 + SIGMA[2]) >>> 0);
    store32LE(out64, 12, (x3 + SIGMA[3]) >>> 0);
    store32LE(out64, 16, (x4 + k0) >>> 0);
    store32LE(out64, 20, (x5 + k1) >>> 0);
    store32LE(out64, 24, (x6 + k2) >>> 0);
    store32LE(out64, 28, (x7 + k3) >>> 0);
    store32LE(out64, 32, (x8 + k4) >>> 0);
    store32LE(out64, 36, (x9 + k5) >>> 0);
    store32LE(out64, 40, (x10 + k6) >>> 0);
    store32LE(out64, 44, (x11 + k7) >>> 0);
    store32LE(out64, 48, (x12 + (counter >>> 0)) >>> 0);
    store32LE(out64, 52, (x13 + n0) >>> 0);
    store32LE(out64, 56, (x14 + n1) >>> 0);
    store32LE(out64, 60, (x15 + n2) >>> 0);
  }

  function chacha20Xor(key, counter, nonce, input) {
    const out = new Uint8Array(input.length);
    const block = new Uint8Array(64);
    let ctr = counter >>> 0;
    for (let off = 0; off < input.length; off += 64) {
      chacha20Block(key, ctr, nonce, block);
      ctr = (ctr + 1) >>> 0;
      const take = Math.min(64, input.length - off);
      for (let i = 0; i < take; i++) {
        out[off + i] = input[off + i] ^ block[i];
      }
    }
    return out;
  }

  /**
   * Poly1305 using 10 x 13-bit limbs (10 * 13 = 130).
   * Max intermediate sum is ~50 * 2^27 (< 2^33), safely far below Number.MAX_SAFE_INTEGER (2^53 - 1).
   */
  function poly1305Mac(otk32, parts) {
    // Clamp r (bytes 0..15)
    const rb = new Uint8Array(16);
    for (let i = 0; i < 16; i++) rb[i] = otk32[i];
    rb[3] &= 15; rb[7] &= 15; rb[11] &= 15; rb[15] &= 15;
    rb[4] &= 252; rb[8] &= 252; rb[12] &= 252;

    // Unpack 128-bit r into 10 x 13-bit limbs
    const r0 = (rb[0] | (rb[1] << 8)) & 0x1fff;
    const r1 = ((rb[1] >>> 5) | (rb[2] << 3) | (rb[3] << 11)) & 0x1fff;
    const r2 = ((rb[3] >>> 2) | (rb[4] << 6)) & 0x1fff;
    const r3 = ((rb[4] >>> 7) | (rb[5] << 1) | (rb[6] << 9)) & 0x1fff;
    const r4 = ((rb[6] >>> 4) | (rb[7] << 4) | (rb[8] << 12)) & 0x1fff;
    const r5 = ((rb[8] >>> 1) | (rb[9] << 7)) & 0x1fff;
    const r6 = ((rb[9] >>> 6) | (rb[10] << 2) | (rb[11] << 10)) & 0x1fff;
    const r7 = ((rb[11] >>> 3) | (rb[12] << 5)) & 0x1fff;
    const r8 = (rb[13] | (rb[14] << 8)) & 0x1fff;
    const r9 = ((rb[14] >>> 5) | (rb[15] << 3)) & 0x1fff;

    const s1 = r1 * 5, s2 = r2 * 5, s3 = r3 * 5, s4 = r4 * 5, s5 = r5 * 5;
    const s6 = r6 * 5, s7 = r7 * 5, s8 = r8 * 5, s9 = r9 * 5;

    let h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0;
    let h5 = 0, h6 = 0, h7 = 0, h8 = 0, h9 = 0;

    const blk = new Uint8Array(17);

    function feedBlock(buf, off, len) {
      for (let i = 0; i < 17; i++) blk[i] = 0;
      for (let i = 0; i < len; i++) blk[i] = buf[off + i];
      blk[len] = 1; // hibit

      h0 += (blk[0] | (blk[1] << 8)) & 0x1fff;
      h1 += ((blk[1] >>> 5) | (blk[2] << 3) | (blk[3] << 11)) & 0x1fff;
      h2 += ((blk[3] >>> 2) | (blk[4] << 6)) & 0x1fff;
      h3 += ((blk[4] >>> 7) | (blk[5] << 1) | (blk[6] << 9)) & 0x1fff;
      h4 += ((blk[6] >>> 4) | (blk[7] << 4) | (blk[8] << 12)) & 0x1fff;
      h5 += ((blk[8] >>> 1) | (blk[9] << 7)) & 0x1fff;
      h6 += ((blk[9] >>> 6) | (blk[10] << 2) | (blk[11] << 10)) & 0x1fff;
      h7 += ((blk[11] >>> 3) | (blk[12] << 5)) & 0x1fff;
      h8 += (blk[13] | (blk[14] << 8)) & 0x1fff;
      h9 += ((blk[14] >>> 5) | (blk[15] << 3) | (blk[16] << 11)) & 0x1fff;

      const d0 = h0*r0 + h1*s9 + h2*s8 + h3*s7 + h4*s6 + h5*s5 + h6*s4 + h7*s3 + h8*s2 + h9*s1;
      const d1 = h0*r1 + h1*r0 + h2*s9 + h3*s8 + h4*s7 + h5*s6 + h6*s5 + h7*s4 + h8*s3 + h9*s2;
      const d2 = h0*r2 + h1*r1 + h2*r0 + h3*s9 + h4*s8 + h5*s7 + h6*s6 + h7*s5 + h8*s4 + h9*s3;
      const d3 = h0*r3 + h1*r2 + h2*r1 + h3*r0 + h4*s9 + h5*s8 + h6*s7 + h7*s6 + h8*s5 + h9*s4;
      const d4 = h0*r4 + h1*r3 + h2*r2 + h3*r1 + h4*r0 + h5*s9 + h6*s8 + h7*s7 + h8*s6 + h9*s5;
      const d5 = h0*r5 + h1*r4 + h2*r3 + h3*r2 + h4*r1 + h5*r0 + h6*s9 + h7*s8 + h8*s7 + h9*s6;
      const d6 = h0*r6 + h1*r5 + h2*r4 + h3*r3 + h4*r2 + h5*r1 + h6*r0 + h7*s9 + h8*s8 + h9*s7;
      const d7 = h0*r7 + h1*r6 + h2*r5 + h3*r4 + h4*r3 + h5*r2 + h6*r1 + h7*r0 + h8*s9 + h9*s8;
      const d8 = h0*r8 + h1*r7 + h2*r6 + h3*r5 + h4*r4 + h5*r3 + h6*r2 + h7*r1 + h8*r0 + h9*s9;
      const d9 = h0*r9 + h1*r8 + h2*r7 + h3*r6 + h4*r5 + h5*r4 + h6*r3 + h7*r2 + h8*r1 + h9*r0;

      let c;
      c = Math.floor(d0 / 8192); h0 = d0 - c * 8192;
      let t1 = d1 + c; c = Math.floor(t1 / 8192); h1 = t1 - c * 8192;
      let t2 = d2 + c; c = Math.floor(t2 / 8192); h2 = t2 - c * 8192;
      let t3 = d3 + c; c = Math.floor(t3 / 8192); h3 = t3 - c * 8192;
      let t4 = d4 + c; c = Math.floor(t4 / 8192); h4 = t4 - c * 8192;
      let t5 = d5 + c; c = Math.floor(t5 / 8192); h5 = t5 - c * 8192;
      let t6 = d6 + c; c = Math.floor(t6 / 8192); h6 = t6 - c * 8192;
      let t7 = d7 + c; c = Math.floor(t7 / 8192); h7 = t7 - c * 8192;
      let t8 = d8 + c; c = Math.floor(t8 / 8192); h8 = t8 - c * 8192;
      let t9 = d9 + c; c = Math.floor(t9 / 8192); h9 = t9 - c * 8192;
      h0 += c * 5;
      c = Math.floor(h0 / 8192); h0 = h0 - c * 8192;
      h1 += c;
    }

    // Stream all chunks through 16-byte accumulator
    const tail = new Uint8Array(16);
    let tailLen = 0;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      let off = 0;
      if (tailLen > 0) {
        const need = Math.min(16 - tailLen, part.length);
        tail.set(part.subarray(0, need), tailLen);
        tailLen += need;
        off += need;
        if (tailLen === 16) {
          feedBlock(tail, 0, 16);
          tailLen = 0;
        }
      }
      while (off + 16 <= part.length) {
        feedBlock(part, off, 16);
        off += 16;
      }
      if (off < part.length) {
        tailLen = part.length - off;
        tail.set(part.subarray(off), 0);
      }
    }
    if (tailLen > 0) {
      feedBlock(tail, 0, tailLen);
    }

    // Full carry propagation
    let c;
    c = h1 >>> 13; h1 &= 0x1fff; h2 += c;
    c = h2 >>> 13; h2 &= 0x1fff; h3 += c;
    c = h3 >>> 13; h3 &= 0x1fff; h4 += c;
    c = h4 >>> 13; h4 &= 0x1fff; h5 += c;
    c = h5 >>> 13; h5 &= 0x1fff; h6 += c;
    c = h6 >>> 13; h6 &= 0x1fff; h7 += c;
    c = h7 >>> 13; h7 &= 0x1fff; h8 += c;
    c = h8 >>> 13; h8 &= 0x1fff; h9 += c;
    c = h9 >>> 13; h9 &= 0x1fff; h0 += c * 5;
    c = h0 >>> 13; h0 &= 0x1fff; h1 += c;

    // Compute g = h + 5 - 2^130
    let g0 = h0 + 5; c = g0 >>> 13; g0 &= 0x1fff;
    let g1 = h1 + c; c = g1 >>> 13; g1 &= 0x1fff;
    let g2 = h2 + c; c = g2 >>> 13; g2 &= 0x1fff;
    let g3 = h3 + c; c = g3 >>> 13; g3 &= 0x1fff;
    let g4 = h4 + c; c = g4 >>> 13; g4 &= 0x1fff;
    let g5 = h5 + c; c = g5 >>> 13; g5 &= 0x1fff;
    let g6 = h6 + c; c = g6 >>> 13; g6 &= 0x1fff;
    let g7 = h7 + c; c = g7 >>> 13; g7 &= 0x1fff;
    let g8 = h8 + c; c = g8 >>> 13; g8 &= 0x1fff;
    let g9 = h9 + c - (1 << 13);

    // Select h if g9 < 0 (bit 31 set), else select g
    const mask = (g9 >>> 31) - 1; // 0xffffffff if g >= 2^130, 0 if h < 2^130 - 5
    const nmask = ~mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);
    h5 = (h5 & nmask) | (g5 & mask);
    h6 = (h6 & nmask) | (g6 & mask);
    h7 = (h7 & nmask) | (g7 & mask);
    h8 = (h8 & nmask) | (g8 & mask);
    h9 = (h9 & nmask) | (g9 & mask);

    // Repack low 128 bits into 4 x uint32 little-endian
    const f0 = (h0 | (h1 << 13) | (h2 << 26)) >>> 0;
    const f1 = ((h2 >>> 6) | (h3 << 7) | (h4 << 20)) >>> 0;
    const f2 = ((h4 >>> 12) | (h5 << 1) | (h6 << 14) | (h7 << 27)) >>> 0;
    const f3 = ((h7 >>> 5) | (h8 << 8) | (h9 << 21)) >>> 0;

    // Add s (bytes 16..31 of otk32) modulo 2^128
    let sum;
    sum = f0 + load32LE(otk32, 16);
    const w0 = sum >>> 0; c = Math.floor(sum / 4294967296);
    sum = f1 + load32LE(otk32, 20) + c;
    const w1 = sum >>> 0; c = Math.floor(sum / 4294967296);
    sum = f2 + load32LE(otk32, 24) + c;
    const w2 = sum >>> 0; c = Math.floor(sum / 4294967296);
    sum = f3 + load32LE(otk32, 28) + c;
    const w3 = sum >>> 0;

    const tag = new Uint8Array(16);
    store32LE(tag, 0, w0);
    store32LE(tag, 4, w1);
    store32LE(tag, 8, w2);
    store32LE(tag, 12, w3);
    return tag;
  }

  function lenBlock(aadLen, ctLen) {
    const out = new Uint8Array(16);
    store32LE(out, 0, aadLen >>> 0);
    store32LE(out, 4, Math.floor(aadLen / 4294967296) >>> 0);
    store32LE(out, 8, ctLen >>> 0);
    store32LE(out, 12, Math.floor(ctLen / 4294967296) >>> 0);
    return out;
  }

  const ZEROS = new Uint8Array(16);

  function computeTag(key, nonce, aad, ciphertext) {
    const block0 = new Uint8Array(64);
    chacha20Block(key, 0, nonce, block0);
    const parts = [];
    if (aad.length) {
      parts.push(aad);
      const padA = (16 - (aad.length % 16)) % 16;
      if (padA) parts.push(ZEROS.subarray(0, padA));
    }
    if (ciphertext.length) {
      parts.push(ciphertext);
      const padC = (16 - (ciphertext.length % 16)) % 16;
      if (padC) parts.push(ZEROS.subarray(0, padC));
    }
    parts.push(lenBlock(aad.length, ciphertext.length));
    return poly1305Mac(block0.subarray(0, 32), parts);
  }

  function seal(key, nonce, plaintext, aad) {
    if (key.length !== 32) throw new Error('key must be 32 bytes');
    if (nonce.length !== 12) throw new Error('nonce must be 12 bytes');
    const ad = aad || new Uint8Array(0);
    const pt = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
    const ct = chacha20Xor(key, 1, nonce, pt);
    const tag = computeTag(key, nonce, ad, ct);
    const out = new Uint8Array(ct.length + 16);
    out.set(ct, 0);
    out.set(tag, ct.length);
    return out;
  }

  function open(key, nonce, sealed, aad) {
    if (key.length !== 32) throw new Error('key must be 32 bytes');
    if (nonce.length !== 12) throw new Error('nonce must be 12 bytes');
    if (sealed.length < 16) return null;
    const ad = aad || new Uint8Array(0);
    const ct = sealed.subarray(0, sealed.length - 16);
    const tag = sealed.subarray(sealed.length - 16);
    const expected = computeTag(key, nonce, ad, ct);
    let diff = 0;
    for (let i = 0; i < 16; i++) diff |= tag[i] ^ expected[i];
    if (diff !== 0) return null;
    return chacha20Xor(key, 1, nonce, ct);
  }

  function b64uEncode(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = typeof Buffer !== 'undefined'
      ? Buffer.from(bytes).toString('base64')
      : btoa(bin);
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64uDecode(str) {
    const pad = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(pad, 'base64'));
    }
    const bin = atob(pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  return { seal, open, b64uEncode, b64uDecode };
});
