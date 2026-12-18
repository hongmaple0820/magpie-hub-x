import { MAX_FRAME_BYTES } from "./constants.mjs";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const arr = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) arr[B64_ALPHABET.charCodeAt(i)] = i;
  arr["-".charCodeAt(0)] = 62;
  arr["_".charCodeAt(0)] = 63;
  return arr;
})();

export function bytesToBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < u8.length; i += 3) {
    const a = u8[i];
    const b = i + 1 < u8.length ? u8[i + 1] : 0;
    const c = i + 2 < u8.length ? u8[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHABET[(n >>> 18) & 63];
    out += B64_ALPHABET[(n >>> 12) & 63];
    if (i + 1 < u8.length) out += B64_ALPHABET[(n >>> 6) & 63];
    if (i + 2 < u8.length) out += B64_ALPHABET[n & 63];
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_");
}

export function base64UrlToBytes(str) {
  const clean = String(str || "").replace(/=+$/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const has2 = i + 2 < clean.length;
    const has3 = i + 3 < clean.length;
    const c2 = has2 ? (B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0) : 0;
    const c3 = has3 ? (B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0) : 0;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[p++] = (n >>> 16) & 0xff;
    if (has2) out[p++] = (n >>> 8) & 0xff;
    if (has3) out[p++] = n & 0xff;
  }
  return out.subarray(0, p);
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function utf8ToBytes(str) {
  return utf8Encoder.encode(String(str));
}

export function bytesToUtf8(bytes) {
  return utf8Decoder.decode(bytes);
}

// ── SHA-256 & HKDF-SHA256 (FIPS 180-4 / RFC 5869) ────────────────────────────
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function pureSha256(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000);
  const bitLenLo = (data.length * 8) >>> 0;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i], false);
  return out;
}

export function pureHmacSha256(key, data) {
  let k = key instanceof Uint8Array ? key : new Uint8Array(key);
  if (k.length > 64) k = pureSha256(k);
  const kPad = new Uint8Array(64);
  kPad.set(k, 0);
  const ipad = new Uint8Array(64 + data.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    ipad[i] = kPad[i] ^ 0x36;
    opad[i] = kPad[i] ^ 0x5c;
  }
  ipad.set(data, 64);
  opad.set(pureSha256(ipad), 64);
  return pureSha256(opad);
}

export function pureHkdfSha256(ikm, salt, info, length = 32) {
  const s = salt && salt.length > 0 ? salt : new Uint8Array(32);
  const prk = pureHmacSha256(s, ikm);
  const n = Math.ceil(length / 32);
  const okm = new Uint8Array(n * 32);
  let prev = new Uint8Array(0);
  for (let i = 1; i <= n; i++) {
    const blockIn = new Uint8Array(prev.length + info.length + 1);
    blockIn.set(prev, 0);
    blockIn.set(info, prev.length);
    blockIn[prev.length + info.length] = i;
    prev = pureHmacSha256(prk, blockIn);
    okm.set(prev, (i - 1) * 32);
  }
  return okm.subarray(0, length);
}

// ── X25519 (RFC 7748 Montgomery Ladder, TweetNaCl 16-limb Float64 GF25519) ───
function gf(init) {
  const r = new Float64Array(16);
  if (init) {
    for (let i = 0; i < init.length; i++) r[i] = init[i];
  }
  return r;
}

const GF_121665 = gf([0xdb41, 1]);

function car25519(o) {
  for (let i = 0; i < 16; i++) {
    o[i] += 65536;
    const c = Math.floor(o[i] / 65536);
    o[(i + 1) * (i < 15 ? 1 : 0)] += c - 1 + 37 * (c - 1) * (i === 15 ? 1 : 0);
    o[i] -= c * 65536;
  }
}

function sel25519(p, q, b) {
  const c = ~(b - 1);
  for (let i = 0; i < 16; i++) {
    const t = c & (p[i] ^ q[i]);
    p[i] ^= t;
    q[i] ^= t;
  }
}

function pack25519(o, n) {
  const t = gf(n);
  const m = gf();
  car25519(t);
  car25519(t);
  car25519(t);
  for (let j = 0; j < 2; j++) {
    m[0] = t[0] - 0xffed;
    for (let i = 1; i < 15; i++) {
      m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
      m[i - 1] &= 0xffff;
    }
    m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
    const b = (m[15] >> 16) & 1;
    m[14] &= 0xffff;
    sel25519(t, m, 1 - b);
  }
  for (let i = 0; i < 16; i++) {
    o[2 * i] = t[i] & 0xff;
    o[2 * i + 1] = t[i] >> 8;
  }
}

function unpack25519(o, n) {
  for (let i = 0; i < 16; i++) o[i] = n[2 * i] + (n[2 * i + 1] << 8);
  o[15] &= 0x7fff;
}

function A(o, a, b) {
  for (let i = 0; i < 16; i++) o[i] = a[i] + b[i];
}

function Z(o, a, b) {
  for (let i = 0; i < 16; i++) o[i] = a[i] - b[i];
}

function M(o, a, b) {
  const t = new Float64Array(31);
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < 16; j++) t[i + j] += a[i] * b[j];
  }
  for (let i = 0; i < 15; i++) t[i] += 38 * t[i + 16];
  for (let i = 0; i < 16; i++) o[i] = t[i];
  car25519(o);
  car25519(o);
}

function S(o, a) {
  M(o, a, a);
}

function inv25519(o, i) {
  const c = gf(i);
  for (let a = 253; a >= 0; a--) {
    S(c, c);
    if (a !== 2 && a !== 4) M(c, c, i);
  }
  for (let a = 0; a < 16; a++) o[a] = c[a];
}

export function pureX25519(scalar32, point32) {
  const z = new Uint8Array(32);
  for (let i = 0; i < 32; i++) z[i] = scalar32[i];
  z[0] &= 248;
  z[31] = (z[31] & 127) | 64;

  const x = new Float64Array(80);
  const a = gf([1]), b = gf(), c = gf(), d = gf([1]), e = gf(), f = gf();
  unpack25519(x, point32);
  for (let i = 0; i < 16; i++) b[i] = x[i];

  for (let i = 254; i >= 0; --i) {
    const r = (z[i >>> 3] >>> (i & 7)) & 1;
    sel25519(a, b, r);
    sel25519(c, d, r);
    A(e, a, c);
    Z(a, a, c);
    A(c, b, d);
    Z(b, b, d);
    S(d, e);
    S(f, a);
    M(a, c, a);
    M(c, b, e);
    A(e, a, c);
    Z(a, a, c);
    S(b, a);
    Z(c, d, f);
    M(a, c, GF_121665);
    A(a, a, d);
    M(c, c, a);
    M(a, d, f);
    M(d, b, x);
    S(b, e);
    sel25519(a, b, r);
    sel25519(c, d, r);
  }
  for (let i = 0; i < 16; i++) {
    x[i + 16] = a[i];
    x[i + 32] = c[i];
    x[i + 48] = b[i];
    x[i + 64] = d[i];
  }
  inv25519(x.subarray(32, 48), x.subarray(32, 48));
  M(x.subarray(16, 32), x.subarray(16, 32), x.subarray(32, 48));
  const out = new Uint8Array(32);
  pack25519(out, x.subarray(16, 32));
  return out;
}

const X25519_BASEPOINT = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

export function pureX25519PublicFromPrivate(priv32) {
  return pureX25519(priv32, X25519_BASEPOINT);
}

export function pureComputeDH(privB64, pubB64) {
  const priv = base64UrlToBytes(privB64);
  const pub = base64UrlToBytes(pubB64);
  if (priv.length !== 32 || pub.length !== 32) {
    throw new Error("X25519 key must be 32 bytes");
  }
  return pureX25519(priv, pub);
}

export function pureDeriveSessionKeys({
  clientStaticPubB64,
  clientEphemeralPubB64,
  hostStaticPubB64,
  hostEphemeralPubB64,
  dh1,
  dh2,
  dh3,
}) {
  const prefix = utf8ToBytes("magpie-hub-e2ee-v1|");
  const cs = base64UrlToBytes(clientStaticPubB64);
  const ce = base64UrlToBytes(clientEphemeralPubB64);
  const hs = base64UrlToBytes(hostStaticPubB64);
  const he = base64UrlToBytes(hostEphemeralPubB64);
  const transcript = new Uint8Array(prefix.length + 128);
  transcript.set(prefix, 0);
  transcript.set(cs, prefix.length);
  transcript.set(ce, prefix.length + 32);
  transcript.set(hs, prefix.length + 64);
  transcript.set(he, prefix.length + 96);

  const transcriptHash = pureSha256(transcript);
  const ikm = new Uint8Array(96);
  ikm.set(dh1, 0);
  ikm.set(dh2, 32);
  ikm.set(dh3, 64);

  const c2sKey = pureHkdfSha256(ikm, transcriptHash, utf8ToBytes("magpie-c2s"), 32);
  const s2cKey = pureHkdfSha256(ikm, transcriptHash, utf8ToBytes("magpie-s2c"), 32);
  return { c2sKey, s2cKey, transcriptHash: bytesToBase64Url(transcriptHash) };
}

// ── ChaCha20-Poly1305 AEAD (RFC 8439) ────────────────────────────────────────
function rotl32(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function readU32LE(bytes, off) {
  return (
    bytes[off] |
    (bytes[off + 1] << 8) |
    (bytes[off + 2] << 16) |
    (bytes[off + 3] << 24)
  ) >>> 0;
}

function chacha20Block(key32, counter, nonce12) {
  const st = new Uint32Array(16);
  st[0] = 0x61707865;
  st[1] = 0x3320646e;
  st[2] = 0x79622d32;
  st[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) st[4 + i] = readU32LE(key32, i * 4);
  st[12] = counter >>> 0;
  for (let i = 0; i < 3; i++) st[13 + i] = readU32LE(nonce12, i * 4);

  const w = new Uint32Array(st);
  for (let i = 0; i < 10; i++) {
    quarterRound(w, 0, 4, 8, 12);
    quarterRound(w, 1, 5, 9, 13);
    quarterRound(w, 2, 6, 10, 14);
    quarterRound(w, 3, 7, 11, 15);
    quarterRound(w, 0, 5, 10, 15);
    quarterRound(w, 1, 6, 11, 12);
    quarterRound(w, 2, 7, 8, 13);
    quarterRound(w, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) dv.setUint32(i * 4, (w[i] + st[i]) >>> 0, true);
  return out;
}

function chacha20Xor(key32, counter0, nonce12, input) {
  const out = new Uint8Array(input.length);
  let counter = counter0 >>> 0;
  for (let off = 0; off < input.length; off += 64) {
    const ks = chacha20Block(key32, counter, nonce12);
    counter = (counter + 1) >>> 0;
    const end = Math.min(64, input.length - off);
    for (let i = 0; i < end; i++) out[off + i] = input[off + i] ^ ks[i];
  }
  return out;
}

// 10 x 13-bit limb Poly1305: exact integer arithmetic inside IEEE-754 float64 (max intermediate ~2^33 << 2^53)
function poly1305Mac(otk32, msg) {
  const rBytes = new Uint8Array(16);
  rBytes.set(otk32.subarray(0, 16), 0);
  rBytes[3] &= 15; rBytes[7] &= 15; rBytes[11] &= 15; rBytes[15] &= 15;
  rBytes[4] &= 252; rBytes[8] &= 252; rBytes[12] &= 252;

  const r = new Float64Array(10);
  const decode13 = (src16, out10, hibit = 0) => {
    // Unpack 128 bits + optional hibit at bit 128 into 10 x 13-bit limbs
    let acc = 0;
    let bits = 0;
    let idx = 0;
    for (let i = 0; i < 16; i++) {
      acc += src16[i] * (1 << bits);
      bits += 8;
      while (bits >= 13) {
        out10[idx++] = acc & 0x1fff;
        acc = Math.floor(acc / 8192);
        bits -= 13;
      }
    }
    // At i=16: bits is 128 - 9*13 = 11 bits remaining in acc; add hibit at bit 11 (2^11 = 2048)
    out10[9] = acc + (hibit ? 2048 : 0);
  };

  decode13(rBytes, r, 0);
  const h = new Float64Array(10);
  const n = new Float64Array(10);
  const d = new Float64Array(10);

  for (let off = 0; off < msg.length; off += 16) {
    const rem = msg.length - off;
    const block = new Uint8Array(16);
    if (rem >= 16) {
      block.set(msg.subarray(off, off + 16), 0);
      decode13(block, n, 1);
    } else {
      block.set(msg.subarray(off), 0);
      block[rem] = 1;
      decode13(block, n, 0);
    }
    for (let i = 0; i < 10; i++) h[i] += n[i];

    for (let k = 0; k < 10; k++) {
      let sum = 0;
      for (let i = 0; i < 10; i++) {
        const j = k - i;
        if (j >= 0) sum += h[i] * r[j];
        else sum += 5 * h[i] * r[j + 10];
      }
      d[k] = sum;
    }

    let carry = 0;
    for (let i = 0; i < 10; i++) {
      const v = d[i] + carry;
      h[i] = v % 8192;
      carry = Math.floor(v / 8192);
    }
    // Carry out of bit 130 wraps multiplied by 5 into h[0]
    h[0] += carry * 5;
    carry = Math.floor(h[0] / 8192);
    h[0] %= 8192;
    h[1] += carry;
  }

  // Normalize carries once more across all limbs
  let c = 0;
  for (let i = 0; i < 10; i++) {
    const v = h[i] + c;
    h[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  h[0] += c * 5;
  c = Math.floor(h[0] / 8192);
  h[0] %= 8192;
  h[1] += c;

  // Final conditional subtraction of p = 2^130 - 5: compute g = h + 5
  const g = new Float64Array(10);
  c = 5;
  for (let i = 0; i < 10; i++) {
    const v = h[i] + c;
    g[i] = v % 8192;
    c = Math.floor(v / 8192);
  }
  // If g overflowed bit 130 (c === 1), h >= p so take g; else take h
  const useG = c & 1;
  const src = useG ? g : h;

  // Pack 10 x 13-bit limbs into 16 bytes (mod 2^128) + s[0..15]
  const tag = new Uint8Array(16);
  let bitBuf = 0;
  let bitCnt = 0;
  let outByte = 0;
  let carryAdd = 0;
  for (let i = 0; i < 10 && outByte < 16; i++) {
    bitBuf += src[i] * (1 << bitCnt);
    bitCnt += 13;
    while (bitCnt >= 8 && outByte < 16) {
      const b = bitBuf & 0xff;
      const sum = b + otk32[16 + outByte] + carryAdd;
      tag[outByte++] = sum & 0xff;
      carryAdd = sum >> 8;
      bitBuf = Math.floor(bitBuf / 256);
      bitCnt -= 8;
    }
  }
  return tag;
}

function buildPoly1305Data(aad, ct) {
  const pad16 = (len) => (len % 16 === 0 ? 0 : 16 - (len % 16));
  const aadPad = pad16(aad.length);
  const ctPad = pad16(ct.length);
  const total = aad.length + aadPad + ct.length + ctPad + 16;
  const buf = new Uint8Array(total);
  let p = 0;
  buf.set(aad, p); p += aad.length + aadPad;
  buf.set(ct, p); p += ct.length + ctPad;
  const dv = new DataView(buf.buffer);
  dv.setUint32(p, aad.length >>> 0, true);
  dv.setUint32(p + 4, Math.floor(aad.length / 0x100000000), true);
  dv.setUint32(p + 8, ct.length >>> 0, true);
  dv.setUint32(p + 12, Math.floor(ct.length / 0x100000000), true);
  return buf;
}

export function pureChaCha20Poly1305Encrypt(key32, nonce12, plaintext, aad = new Uint8Array(0)) {
  const otk = chacha20Block(key32, 0, nonce12).subarray(0, 32);
  const ciphertext = chacha20Xor(key32, 1, nonce12, plaintext);
  const macInput = buildPoly1305Data(aad, ciphertext);
  const tag = poly1305Mac(otk, macInput);
  return { ciphertext, tag };
}

export function pureChaCha20Poly1305Decrypt(key32, nonce12, ciphertext, tag16, aad = new Uint8Array(0)) {
  const otk = chacha20Block(key32, 0, nonce12).subarray(0, 32);
  const macInput = buildPoly1305Data(aad, ciphertext);
  const expectedTag = poly1305Mac(otk, macInput);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expectedTag[i] ^ tag16[i];
  if (diff !== 0) {
    throw new Error("ChaCha20-Poly1305 authentication failed");
  }
  return chacha20Xor(key32, 1, nonce12, ciphertext);
}

function makeSeqNonce(seq) {
  const nonce = new Uint8Array(12);
  const dv = new DataView(nonce.buffer);
  dv.setUint32(4, seq >>> 0, true);
  dv.setUint32(8, Math.floor(seq / 0x100000000), true);
  return nonce;
}

function makeSeqAad(dir, seq) {
  const aad = new Uint8Array(9);
  aad[0] = dir;
  const dv = new DataView(aad.buffer);
  dv.setUint32(1, seq >>> 0, true);
  dv.setUint32(5, Math.floor(seq / 0x100000000), true);
  return aad;
}

/**
 * Pure-JS SealedChannel wire-compatible with packages/protocol/src/crypto.mjs SealedChannel
 * (when host/client negotiate non-zstd framing or payloads <= COMPRESS_THRESHOLD_BYTES).
 */
export class PureSealedChannel {
  constructor({ role, c2sKey, s2cKey }) {
    if (role !== "client" && role !== "host") throw new Error("PureSealedChannel role must be client or host");
    this.role = role;
    this.sendKey = role === "client" ? c2sKey : s2cKey;
    this.recvKey = role === "client" ? s2cKey : c2sKey;
    this.sendDir = role === "client" ? 0x01 : 0x02;
    this.recvDir = role === "client" ? 0x02 : 0x01;
    this.sendSeq = 0;
    this.recvSeq = 0;
  }

  sealBinary(payload) {
    const raw = payload instanceof Uint8Array
      ? payload
      : utf8ToBytes(typeof payload === "string" ? payload : JSON.stringify(payload));
    if (raw.length > MAX_FRAME_BYTES) throw new Error("Payload exceeds MAX_FRAME_BYTES");

    const framed = new Uint8Array(1 + raw.length);
    framed[0] = 0x00; // raw (no compression)
    framed.set(raw, 1);

    const seq = this.sendSeq++;
    const { ciphertext, tag } = pureChaCha20Poly1305Encrypt(
      this.sendKey,
      makeSeqNonce(seq),
      framed,
      makeSeqAad(this.sendDir, seq),
    );

    const out = new Uint8Array(24 + ciphertext.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, seq >>> 0, true);
    dv.setUint32(4, Math.floor(seq / 0x100000000), true);
    out.set(tag, 8);
    out.set(ciphertext, 24);
    return out;
  }

  openBinary(packet) {
    const buf = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
    if (buf.length < 25 || buf.length > MAX_FRAME_BYTES + 64) {
      throw new Error("Invalid sealed frame length");
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const seqLo = dv.getUint32(0, true);
    const seqHi = dv.getUint32(4, true);
    const seq = seqLo + seqHi * 0x100000000;
    if (seq !== this.recvSeq) {
      throw new Error(`Replay or out-of-order frame: expected seq=${this.recvSeq}, got=${seq}`);
    }
    const tag = buf.subarray(8, 24);
    const ct = buf.subarray(24);
    const framed = pureChaCha20Poly1305Decrypt(
      this.recvKey,
      makeSeqNonce(seq),
      ct,
      tag,
      makeSeqAad(this.recvDir, seq),
    );
    this.recvSeq += 1;
    if (framed.length < 1) throw new Error("Empty decrypted frame");
    if (framed[0] !== 0x00) {
      throw new Error(`Unsupported compression flag in PureSealedChannel: ${framed[0]}`);
    }
    return framed.subarray(1);
  }

  sealText(obj) {
    return bytesToBase64Url(this.sealBinary(obj));
  }

  openText(encoded) {
    return bytesToUtf8(this.openBinary(base64UrlToBytes(encoded)));
  }

  openJson(encodedOrBuf) {
    const raw = typeof encodedOrBuf === "string"
      ? this.openBinary(base64UrlToBytes(encodedOrBuf))
      : this.openBinary(encodedOrBuf);
    return JSON.parse(bytesToUtf8(raw));
  }
}
