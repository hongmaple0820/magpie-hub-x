import crypto from "node:crypto";
import zlib from "node:zlib";
import { COMPRESS_THRESHOLD_BYTES, MAX_FRAME_BYTES, PAIRING_URI_MAX_LEN } from "./constants.mjs";

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export function toBase64Url(buf) {
  return Buffer.from(buf).toString("base64url");
}

export function fromBase64Url(str) {
  if (typeof str !== "string" || !str.length) throw new Error("Invalid base64url input");
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (norm.length % 4)) % 4;
  return Buffer.from(norm + "=".repeat(pad), "base64");
}

export function generateX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const rawPub = spki.subarray(spki.length - 32);
  const rawPriv = pkcs8.subarray(pkcs8.length - 32);
  return {
    publicKeyB64: toBase64Url(rawPub),
    privateKeyB64: toBase64Url(rawPriv),
  };
}

function importX25519Public(pubB64) {
  const raw = fromBase64Url(pubB64);
  if (raw.length !== 32) throw new Error("X25519 public key must be 32 bytes");
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function importX25519Private(privB64) {
  const raw = fromBase64Url(privB64);
  if (raw.length !== 32) throw new Error("X25519 private key must be 32 bytes");
  return crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
}

export function computeDH(privB64, pubB64) {
  return crypto.diffieHellman({
    privateKey: importX25519Private(privB64),
    publicKey: importX25519Public(pubB64),
  });
}

export function fingerprintPubKey(pubB64) {
  const raw = fromBase64Url(pubB64);
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Derive directional AEAD keys from Noise-IK-style dual-DH + host ephemeral DH.
 * Both initiator (client) and responder (host) arrive at identical { c2sKey, s2cKey, transcriptHash }.
 */
export function deriveSessionKeys({
  clientStaticPubB64,
  clientEphemeralPubB64,
  hostStaticPubB64,
  hostEphemeralPubB64,
  dh1, // DH(clientEphemeral, hostStatic)
  dh2, // DH(clientStatic, hostStatic)
  dh3, // DH(clientEphemeral, hostEphemeral)
}) {
  const transcript = Buffer.concat([
    Buffer.from("magpie-hub-e2ee-v1|"),
    fromBase64Url(clientStaticPubB64),
    fromBase64Url(clientEphemeralPubB64),
    fromBase64Url(hostStaticPubB64),
    fromBase64Url(hostEphemeralPubB64),
  ]);
  const transcriptHash = crypto.createHash("sha256").update(transcript).digest();
  const ikm = Buffer.concat([dh1, dh2, dh3]);
  const c2sKey = Buffer.from(crypto.hkdfSync("sha256", ikm, transcriptHash, Buffer.from("magpie-c2s"), 32));
  const s2cKey = Buffer.from(crypto.hkdfSync("sha256", ikm, transcriptHash, Buffer.from("magpie-s2c"), 32));
  return { c2sKey, s2cKey, transcriptHash: toBase64Url(transcriptHash) };
}

function makeNonce(seq) {
  const nonce = Buffer.alloc(12, 0);
  nonce.writeBigUInt64LE(BigInt(seq), 4);
  return nonce;
}

export class SealedChannel {
  /**
   * @param {{ role: "client" | "host", c2sKey: Buffer, s2cKey: Buffer, allowCompress?: boolean }} opts
   */
  constructor({ role, c2sKey, s2cKey, allowCompress = true }) {
    if (role !== "client" && role !== "host") throw new Error("SealedChannel role must be client or host");
    this.role = role;
    this.sendKey = role === "client" ? c2sKey : s2cKey;
    this.recvKey = role === "client" ? s2cKey : c2sKey;
    this.sendDir = role === "client" ? 0x01 : 0x02;
    this.recvDir = role === "client" ? 0x02 : 0x01;
    this.allowCompress = allowCompress !== false;
    this.sendSeq = 0;
    this.recvSeq = 0;
  }

  /**
   * Seal plaintext string or JSON-serializable object into a base64url envelope or binary packet.
   * Format before AEAD: [1B flags: 0x00 raw | 0x01 zstd] + payload
   * Wire envelope (binary): [8B uint64LE seq][16B authTag][ciphertext...]
   */
  sealBinary(payload) {
    const raw = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
    if (raw.length > MAX_FRAME_BYTES) throw new Error("Payload exceeds MAX_FRAME_BYTES");

    let framed;
    if (this.allowCompress && raw.length > COMPRESS_THRESHOLD_BYTES && typeof zlib.zstdCompressSync === "function") {
      const compressed = zlib.zstdCompressSync(raw);
      if (compressed.length < raw.length) {
        framed = Buffer.concat([Buffer.from([0x01]), compressed]);
      } else {
        framed = Buffer.concat([Buffer.from([0x00]), raw]);
      }
    } else {
      framed = Buffer.concat([Buffer.from([0x00]), raw]);
    }

    const seq = this.sendSeq++;
    const nonce = makeNonce(seq);
    const aad = Buffer.alloc(9);
    aad[0] = this.sendDir;
    aad.writeBigUInt64LE(BigInt(seq), 1);

    const cipher = crypto.createCipheriv("chacha20-poly1305", this.sendKey, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(framed), cipher.final()]);
    const tag = cipher.getAuthTag();

    const header = Buffer.alloc(8);
    header.writeBigUInt64LE(BigInt(seq), 0);
    return Buffer.concat([header, tag, ct]);
  }

  openBinary(packet) {
    const buf = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
    if (buf.length < 25 || buf.length > MAX_FRAME_BYTES + 64) {
      throw new Error("Invalid sealed frame length");
    }
    const seqBig = buf.readBigUInt64LE(0);
    const expected = BigInt(this.recvSeq);
    if (seqBig !== expected) {
      throw new Error(`Replay or out-of-order frame: expected seq=${expected}, got=${seqBig}`);
    }
    const tag = buf.subarray(8, 24);
    const ct = buf.subarray(24);

    const nonce = makeNonce(seqBig);
    const aad = Buffer.alloc(9);
    aad[0] = this.recvDir;
    aad.writeBigUInt64LE(seqBig, 1);

    const decipher = crypto.createDecipheriv("chacha20-poly1305", this.recvKey, nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const framed = Buffer.concat([decipher.update(ct), decipher.final()]);
    this.recvSeq += 1;

    if (framed.length < 1) throw new Error("Empty decrypted frame");
    const flag = framed[0];
    const body = framed.subarray(1);
    if (flag === 0x00) return body;
    if (flag === 0x01) {
      if (typeof zlib.zstdDecompressSync !== "function") {
        throw new Error("zstd decompression unavailable in runtime");
      }
      const out = zlib.zstdDecompressSync(body);
      if (out.length > MAX_FRAME_BYTES) throw new Error("Decompressed frame exceeds limit");
      return out;
    }
    throw new Error(`Unknown compression flag: ${flag}`);
  }

  sealText(obj) {
    return toBase64Url(this.sealBinary(obj));
  }

  openText(encoded) {
    const raw = this.openBinary(fromBase64Url(encoded));
    return raw.toString("utf8");
  }

  openJson(encodedOrBuf) {
    const raw = typeof encodedOrBuf === "string"
      ? this.openBinary(fromBase64Url(encodedOrBuf))
      : this.openBinary(encodedOrBuf);
    return JSON.parse(raw.toString("utf8"));
  }
}

export function encodePairingUri(offer) {
  if (!offer || typeof offer !== "object") throw new Error("Invalid pairing offer");
  if (!offer.hostId || !offer.pubKey || !offer.otp) throw new Error("Pairing offer missing required fields");
  const json = JSON.stringify({
    v: 1,
    hostId: String(offer.hostId),
    hostName: String(offer.hostName || offer.hostId),
    os: String(offer.os || process.platform),
    pubKey: String(offer.pubKey),
    otp: String(offer.otp),
    candidates: Array.isArray(offer.candidates) ? offer.candidates.map(String) : [],
    expiresAt: Number(offer.expiresAt || Date.now() + 180_000),
  });
  const uri = `magpie://pair?v=1&code=${toBase64Url(Buffer.from(json, "utf8"))}`;
  if (uri.length > PAIRING_URI_MAX_LEN) throw new Error("Pairing URI too long");
  return uri;
}

export function decodePairingUri(input) {
  if (typeof input !== "string" || input.length > PAIRING_URI_MAX_LEN) {
    throw new Error("Invalid pairing input");
  }
  const trimmed = input.trim();
  let code = trimmed;
  if (/^magpie:\/\//i.test(trimmed)) {
    const m = /^magpie:\/\/pair\/?\?(.+)$/i.exec(trimmed);
    if (!m) throw new Error("Unsupported magpie:// pairing URL");
    const params = new URLSearchParams(m[1]);
    code = params.get("code") || "";
  }
  if (!code) throw new Error("Missing pairing code");
  const parsed = JSON.parse(fromBase64Url(code).toString("utf8"));
  if (!parsed || parsed.v !== 1 || typeof parsed.hostId !== "string" || typeof parsed.pubKey !== "string" || typeof parsed.otp !== "string") {
    throw new Error("Malformed pairing payload");
  }
  // Validate 32-byte key shape
  if (fromBase64Url(parsed.pubKey).length !== 32) {
    throw new Error("Invalid host X25519 public key length");
  }
  return parsed;
}
