import { AGENT_ENGINES, WRIST_PACKET_MAX_BYTES } from "./constants.mjs";

export const INBOX_GROUPS = Object.freeze(["decide", "fix", "suggest"]);
export const ROOM_MESSAGE_MODES = Object.freeze(["visible", "invite", "call"]);
export const RISK_LEVELS = Object.freeze({ low: 0, medium: 1, confirm: 1, high: 2, critical: 3 });

export function normalizeRiskRank(levelOrRank) {
  if (typeof levelOrRank === "number" && Number.isInteger(levelOrRank)) {
    return Math.max(0, Math.min(3, levelOrRank));
  }
  const key = String(levelOrRank || "low").toLowerCase();
  return RISK_LEVELS[key] ?? 1;
}

/**
 * Encode a compact Magpie Wrist Packet v1 (strictly <= 256 UTF-8 bytes).
 * Hard safety fence: whenever rk >= 2 (high/critical), physically strip "ok"/"allow" actions.
 */
export function encodeWristPacket({ t = "ask", id = "", ag = "", rk = 0, s = "", acts = ["ok", "no"] }) {
  const rank = normalizeRiskRank(rk);
  const rawActs = Array.isArray(acts) ? acts.map(String) : [];
  const safeActs = rank >= 2
    ? rawActs.filter((a) => a !== "ok" && a !== "allow" && a !== "allowed-once")
    : rawActs;
  if (rank >= 2 && safeActs.length === 0) safeActs.push("open");

  const base = {
    t: String(t).slice(0, 8),
    id: String(id).slice(0, 24),
    ag: String(ag).slice(0, 12),
    rk: rank,
    s: String(s).replace(/\s+/g, " ").trim(),
    acts: safeActs.slice(0, 3),
  };

  let json = JSON.stringify(base);
  while (Buffer.byteLength(json, "utf8") > WRIST_PACKET_MAX_BYTES && base.s.length > 0) {
    base.s = base.s.slice(0, Math.max(0, base.s.length - 4));
    json = JSON.stringify({ ...base, s: base.s ? base.s + "…" : "" });
  }
  if (Buffer.byteLength(json, "utf8") > WRIST_PACKET_MAX_BYTES) {
    throw new Error("Wrist packet exceeds 256-byte hard ceiling");
  }
  return json;
}

export function decodeWristPacket(raw) {
  const pkt = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!pkt || typeof pkt !== "object") throw new Error("Invalid wrist packet");
  const rk = normalizeRiskRank(pkt.rk);
  const acts = Array.isArray(pkt.acts) ? pkt.acts.map(String) : [];
  // Enforce invariant on decode too
  const safeActs = rk >= 2 ? acts.filter((a) => a !== "ok" && a !== "allow" && a !== "allowed-once") : acts;
  return {
    t: String(pkt.t || "ask"),
    id: String(pkt.id || ""),
    ag: String(pkt.ag || ""),
    rk,
    s: String(pkt.s || ""),
    acts: safeActs,
  };
}

export function validateBotProfile(input) {
  if (!input || typeof input !== "object") throw new Error("Bot profile must be an object");
  const name = String(input.name || "").trim();
  if (!name || name.length > 40) throw new Error("Bot name must be 1..40 characters");
  if (/^(all|everyone|所有人|全体)$/i.test(name)) {
    throw new Error("Bot name cannot be a reserved mention keyword");
  }
  const engine = String(input.engine || "claude").trim();
  if (!AGENT_ENGINES.includes(engine)) {
    throw new Error(`Unsupported agent engine: ${engine}`);
  }
  return {
    id: input.id ? String(input.id) : undefined,
    name,
    engine,
    role: input.role === "chief" ? "chief" : "member",
    modelId: String(input.modelId || "cli-default"),
    thinkingLevel: ["low", "medium", "high", "xhigh"].includes(input.thinkingLevel) ? input.thinkingLevel : "high",
    permissionPreset: ["strict", "workspace-write", "auto-low-med", "yolo"].includes(input.permissionPreset)
      ? input.permissionPreset
      : "workspace-write",
    defaultWorkspace: typeof input.defaultWorkspace === "string" ? input.defaultWorkspace : "",
    systemPrompt: typeof input.systemPrompt === "string" ? input.systemPrompt.slice(0, 4000) : "",
    privateIsolated: Boolean(input.privateIsolated),
  };
}

export function validateGroupWorkspace(input) {
  if (!input || typeof input !== "object") throw new Error("Group must be an object");
  const name = String(input.name || "").trim();
  if (!name || name.length > 60) throw new Error("Group name must be 1..60 characters");
  const workspacePath = String(input.workspacePath || "").trim();
  if (!workspacePath) throw new Error("Group workspacePath is required");
  return {
    id: input.id ? String(input.id) : undefined,
    name,
    workspacePath,
    isolationMode: input.isolationMode === "per-bot-worktree" ? "per-bot-worktree" : "shared-dir",
    adminBotId: input.adminBotId ? String(input.adminBotId) : null,
    dispatchPolicy: input.dispatchPolicy === "round-robin" ? "round-robin" : "admin-first",
    announcement: typeof input.announcement === "string" ? input.announcement.slice(0, 2000) : "",
    memberBotIds: Array.isArray(input.memberBotIds) ? [...new Set(input.memberBotIds.map(String))].slice(0, 12) : [],
  };
}
