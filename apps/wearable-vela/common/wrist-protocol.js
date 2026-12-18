const WRIST_PACKET_MAX_BYTES = 256;

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; }
    else bytes += 3;
  }
  return bytes;
}

/**
 * Parse and enforce the strict Magpie Wrist Packet v1 contract:
 * - Payload <= 256 UTF-8 bytes
 * - High-risk items (rk >= 2) physically strip "ok" / "allow" / "allowed-once" actions.
 */
export function parseWristPacket(raw) {
  const rawStr = typeof raw === "string" ? raw : JSON.stringify(raw || {});
  if (utf8ByteLength(rawStr) > WRIST_PACKET_MAX_BYTES) {
    throw new Error("Wrist packet exceeds 256-byte limit");
  }
  const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== "object") throw new Error("Invalid wrist packet");

  const rk = Math.max(0, Math.min(3, Number(obj.rk ?? 0) || 0));
  const rawActs = Array.isArray(obj.acts) ? obj.acts.map(String) : [];
  const safeActs = rk >= 2
    ? rawActs.filter((a) => a !== "ok" && a !== "allow" && a !== "allowed-once")
    : rawActs;
  if (rk >= 2 && safeActs.length === 0) safeActs.push("open");

  return {
    t: String(obj.t || "ask"),
    id: String(obj.id || ""),
    ag: String(obj.ag || "hub"),
    rk,
    s: String(obj.s || ""),
    acts: safeActs,
    allowOnWrist: rk < 2 && safeActs.includes("ok"),
  };
}

export function vibrationPatternForRisk(rk) {
  const rank = Number(rk) || 0;
  if (rank >= 2) return { mode: "long", repeat: 3, label: "高危急促震动" };
  if (rank === 1) return { mode: "short", repeat: 2, label: "复核双震" };
  return { mode: "short", repeat: 1, label: "低危轻震" };
}

export function buildReplyPayload({ id, action, rk = 0 }) {
  const rank = Number(rk) || 0;
  const act = String(action || "");
  if (rank >= 2 && (act === "ok" || act === "allow" || act === "allowed-once")) {
    throw new Error("WRIST_HIGH_RISK_BLOCKED: High-risk approval forbidden on wrist");
  }
  return {
    type: "wrist.reply",
    id: String(id || ""),
    value: act === "ok" ? "allowed-once" : act === "no" ? "rejected" : act,
    by: "vela-watch",
    ts: Date.now(),
  };
}
