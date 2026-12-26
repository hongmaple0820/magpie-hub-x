import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { openSqlite } from "./sqlite-compat.mjs";
import {
  encodePairingUri,
  fingerprintPubKey,
  generateX25519KeyPair,
} from "../../../packages/protocol/src/index.mjs";

export function defaultHubDataDir(env = process.env) {
  return env.MAGPIE_HUBD_DIR || join(homedir(), ".magpie-hubd");
}

export class DeviceRegistry {
  constructor({ dbPath } = {}) {
    const resolved = dbPath || join(defaultHubDataDir(), "hub.sqlite");
    mkdirSync(dirname(resolved), { recursive: true });
    this.db = openSqlite(resolved);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS host_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        host_id TEXT NOT NULL,
        host_name TEXT NOT NULL,
        pub_key TEXT NOT NULL,
        priv_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_otps (
        otp TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS paired_devices (
        device_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        pub_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        paired_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
    `);
    this.identity = this.#ensureIdentity();
    this._otpFailCount = 0;
    this._otpLockUntil = 0;
  }

  #ensureIdentity() {
    const row = this.db.prepare("SELECT * FROM host_identity WHERE id = 1").get();
    if (row) {
      return {
        hostId: row.host_id,
        hostName: row.host_name,
        publicKeyB64: row.pub_key,
        privateKeyB64: row.priv_key,
        fingerprint: fingerprintPubKey(row.pub_key),
      };
    }
    const kp = generateX25519KeyPair();
    const hostId = "host_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const hostName = hostname() || "Magpie-Host";
    this.db.prepare(
      "INSERT INTO host_identity (id, host_id, host_name, pub_key, priv_key, created_at) VALUES (1, ?, ?, ?, ?, ?)",
    ).run(hostId, hostName, kp.publicKeyB64, kp.privateKeyB64, Date.now());
    return {
      hostId,
      hostName,
      publicKeyB64: kp.publicKeyB64,
      privateKeyB64: kp.privateKeyB64,
      fingerprint: fingerprintPubKey(kp.publicKeyB64),
    };
  }

  createPairingOffer({ candidates = [], ttlMs = 180_000 } = {}) {
    const otp = String(parseInt(randomBytes(4).toString("hex"), 16) % 900000 + 100000);
    const expiresAt = Date.now() + ttlMs;
    this.db.prepare("INSERT OR REPLACE INTO pairing_otps (otp, expires_at, used_at) VALUES (?, ?, NULL)")
      .run(otp, expiresAt);
    const offer = {
      v: 1,
      hostId: this.identity.hostId,
      hostName: this.identity.hostName,
      os: process.platform,
      pubKey: this.identity.publicKeyB64,
      fingerprint: this.identity.fingerprint,
      otp,
      candidates,
      expiresAt,
    };
    return { offer, uri: encodePairingUri(offer) };
  }

  consumeOtpAndRegister({ otp, deviceId, name = "Mobile Device", platform = "android", pubKeyB64 }) {
    if (!otp || !deviceId || !pubKeyB64) {
      return { ok: false, code: "INVALID_PARAMS", error: "Missing pairing credentials" };
    }
    const now = Date.now();
    if (this._otpLockUntil > now) {
      const waitSec = Math.ceil((this._otpLockUntil - now) / 1000);
      return { ok: false, code: "OTP_RATE_LIMITED", error: `配对失败次数过多，请 ${waitSec} 秒后重试` };
    }
    const row = this.db.prepare("SELECT * FROM pairing_otps WHERE otp = ?").get(String(otp));
    if (!row) {
      this._otpFailCount += 1;
      if (this._otpFailCount >= 5) {
        this._otpLockUntil = now + 60_000;
        this._otpFailCount = 0;
      }
      return { ok: false, code: "OTP_INVALID", error: "配对码无效" };
    }
    if (row.used_at) return { ok: false, code: "OTP_USED", error: "配对码已被使用" };
    if (now > row.expires_at) return { ok: false, code: "OTP_EXPIRED", error: "配对码已过期" };
    this._otpFailCount = 0;
    this._otpLockUntil = 0;

    const fp = fingerprintPubKey(pubKeyB64);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const upd = this.db.prepare("UPDATE pairing_otps SET used_at = ? WHERE otp = ? AND used_at IS NULL").run(now, String(otp));
      if (upd.changes !== 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "OTP_USED", error: "配对码已被使用" };
      }
      this.db.prepare(`
        INSERT INTO paired_devices (device_id, name, platform, pub_key, fingerprint, paired_at, last_seen_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(device_id) DO UPDATE SET
          name = excluded.name,
          platform = excluded.platform,
          pub_key = excluded.pub_key,
          fingerprint = excluded.fingerprint,
          last_seen_at = excluded.last_seen_at,
          revoked_at = NULL
      `).run(String(deviceId), String(name).slice(0, 64), String(platform).slice(0, 24), pubKeyB64, fp, now, now);
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return { ok: true, deviceId: String(deviceId), fingerprint: fp };
  }

  verifyDevice(deviceId, pubKeyB64) {
    const row = this.db.prepare("SELECT * FROM paired_devices WHERE device_id = ?").get(String(deviceId));
    if (!row) return { ok: false, code: "DEVICE_NOT_PAIRED", error: "设备未配对" };
    if (row.revoked_at) return { ok: false, code: "DEVICE_REVOKED", error: "设备已被吊销访问权限" };
    if (row.pub_key !== pubKeyB64) {
      return { ok: false, code: "KEY_PIN_MISMATCH", error: "设备公钥指纹不匹配（疑似中间人或密钥变更）" };
    }
    this.db.prepare("UPDATE paired_devices SET last_seen_at = ? WHERE device_id = ?").run(Date.now(), String(deviceId));
    return { ok: true, device: row };
  }

  listDevices() {
    return this.db.prepare(
      "SELECT device_id AS deviceId, name, platform, fingerprint, paired_at AS pairedAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt FROM paired_devices ORDER BY last_seen_at DESC",
    ).all();
  }

  revokeDevice(deviceId) {
    const res = this.db.prepare("UPDATE paired_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
      .run(Date.now(), String(deviceId));
    return { ok: res.changes > 0 };
  }

  close() {
    this.db.close();
  }
}
