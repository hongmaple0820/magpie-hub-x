import { normalizeRiskRank } from "../../../packages/protocol/src/index.mjs";

export class UnifiedInboxEngine {
  constructor({ hudAdapter, botGroupEngine }) {
    this.hud = hudAdapter;
    this.botGroup = botGroupEngine;
  }

  async getInbox() {
    const items = [];

    // 1. Live channel approvals & questions (+ Kestrel local gateway) -> decide
    const localAsks = this.hud.pendingAsks().filter((a) => !a.answered);
    const kestrelAsks = this.hud.kestrelPendingAsks
      ? await this.hud.kestrelPendingAsks().catch(() => [])
      : [];
    const asks = [...localAsks, ...kestrelAsks.filter((a) => !a.answered)];
    for (const a of asks) {
      const level = a.risk?.level || "low";
      const rk = normalizeRiskRank(level);
      items.push({
        id: `ask:${a.id}`,
        ref: a.id,
        kind: a.kind || "approval",
        group: "decide",
        at: a.at || Date.now(),
        host: a.host || "claude",
        sessionId: a.sessionId || "",
        cwd: a.cwd || "",
        toolName: a.toolName || "",
        reason: a.displayReason?.zh || a.reason || "等待用户决定",
        arguments: a.arguments || "",
        questions: a.questions || [],
        blocking: Boolean(a.blocking),
        risk: {
          level,
          rank: rk,
          reason: a.risk?.reason || "",
          biometricRequired: rk >= 2,
          wristAllowEnabled: rk === 0,
        },
      });
    }

    // 2. Paused multi-bot group chains -> fix
    for (const g of this.botGroup.listPausedGroups()) {
      items.push({
        id: `room-paused:${g.id}`,
        ref: g.id,
        kind: "room-paused",
        group: "fix",
        at: g.createdAt || Date.now(),
        groupId: g.id,
        title: g.name,
        reason: g.pauseReason || "群协作已暂停，等待继续",
        risk: { level: "low", rank: 0, biometricRequired: false, wristAllowEnabled: true },
      });
    }

    // 3. Tight provider quotas (>90%) -> fix
    try {
      const q = this.hud.providerQuotas?.();
      for (const p of q?.providers ?? []) {
        for (const w of p.windows ?? []) {
          if (typeof w.percent === "number" && w.percent >= 90) {
            items.push({
              id: `quota:${p.provider}:${w.name}`,
              ref: `${p.provider}:${w.name}`,
              kind: "quota-alert",
              group: "suggest",
              at: Date.now(),
              provider: p.provider,
              reason: `${p.name || p.provider} ${w.name} 已用 ${Math.round(w.percent)}%`,
              risk: { level: "low", rank: 0, biometricRequired: false, wristAllowEnabled: false },
            });
          }
        }
      }
    } catch { /* non-fatal */ }

    const order = { decide: 0, fix: 1, suggest: 2 };
    items.sort((a, b) => (order[a.group] - order[b.group]) || (a.at - b.at));
    const counts = {
      decide: items.filter((i) => i.group === "decide").length,
      fix: items.filter((i) => i.group === "fix").length,
      suggest: items.filter((i) => i.group === "suggest").length,
    };
    return { count: items.length, counts, items };
  }

  async answerItem({ id, ref, value, feedback = "", by = "mobile", biometricVerified = false }) {
    const rawId = ref || String(id || "").replace(/^ask:/, "");
    if (String(id || "").startsWith("room-paused:") || String(rawId).startsWith("grp_")) {
      this.botGroup.resumeGroupChain(rawId);
      return { ok: true, resumed: rawId };
    }

    const isKestrelAsk = String(rawId).startsWith("kestrel_");
    const asks = isKestrelAsk && this.hud.kestrelPendingAsks
      ? await this.hud.kestrelPendingAsks().catch(() => [])
      : this.hud.pendingAsks();
    const target = asks.find((a) => a.id === rawId);
    if (target) {
      const rk = normalizeRiskRank(target.risk?.level || "low");
      const isAllow = value === "allowed-once" || value === "allowed-always";
      if (by === "wrist" && isAllow && rk >= 2) {
        return {
          ok: false,
          code: "WRIST_HIGH_RISK_BLOCKED",
          error: "中高危操作禁止在手环快捷批准，请在手机核验后操作。",
        };
      }
      if (isAllow && rk >= 3 && !biometricVerified) {
        return {
          ok: false,
          code: "BIOMETRIC_REQUIRED",
          error: "高危操作必须通过生物识别确认后方可放行。",
        };
      }
    }

    if (isKestrelAsk && this.hud.answerKestrelAsk) {
      return this.hud.answerKestrelAsk(rawId, value, { by, feedback });
    }
    return this.hud.answerAsk(rawId, value, { by, feedback });
  }
}
