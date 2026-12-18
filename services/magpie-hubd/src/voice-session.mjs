import { randomUUID } from "node:crypto";
import { parseFastVoiceCommand } from "./voice-grammar.mjs";

const CODE_FENCE_RE = /```[\s\S]*?```/g;
const MD_TABLE_ROW_RE = /^\s*\|.*\|\s*$/gm;
const URL_RE = /https?:\/\/\S+/gi;

export function speakableText(raw) {
  return String(raw || "")
    .replace(CODE_FENCE_RE, "（代码块已略过）")
    .replace(MD_TABLE_ROW_RE, "")
    .replace(URL_RE, "链接")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract sentence-bounded speakable chunks (>= minChars unless flush=true)
 * so cascaded text bots can stream audio immediately without waiting for full turn completion.
 */
export function extractSpeakableChunks(buffer, { flush = false, minChars = 8 } = {}) {
  const src = String(buffer || "");
  if (!src.trim()) return { chunks: [], remainder: "" };

  const chunks = [];
  let cursor = 0;
  let pending = "";
  const BOUNDARY_RE = /[。！？!?\n]/g;
  let m;

  while ((m = BOUNDARY_RE.exec(src)) !== null) {
    const piece = src.slice(cursor, m.index + 1);
    cursor = m.index + 1;
    pending += piece;
    const clean = speakableText(pending);
    if (clean.length >= minChars) {
      chunks.push(clean);
      pending = "";
    }
  }

  let remainder = pending + src.slice(cursor);
  if (flush && remainder.trim()) {
    const finalClean = speakableText(remainder);
    if (finalClean) chunks.push(finalClean);
    remainder = "";
  }
  return { chunks, remainder };
}

export class VoiceSessionManager {
  constructor({ agentHub, inbox, botGroup, hud, onEvent, fetchImpl = fetch, env = process.env } = {}) {
    this.agentHub = agentHub;
    this.inbox = inbox;
    this.botGroup = botGroup;
    this.hud = hud;
    this.onEvent = onEvent;
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.sessions = new Map();
  }

  startSession({ mode = "l2-cascaded", groupId = null, botId = null, sessionKey = null, provider = "openai" } = {}) {
    const voiceSessionId = "vs_" + randomUUID().replace(/-/g, "").slice(0, 10);
    const sess = {
      voiceSessionId,
      mode,
      groupId,
      botId,
      sessionKey: sessionKey || `voice_${voiceSessionId}`,
      provider,
      epoch: 1,
      activeTurnSessionKey: null,
      activeTurnToken: null,
      textBuf: "",
      currentClock: null,
      metrics: [],
      createdAt: Date.now(),
    };
    this.sessions.set(voiceSessionId, sess);
    return {
      voiceSessionId,
      mode: sess.mode,
      sessionKey: sess.sessionKey,
      epoch: sess.epoch,
    };
  }

  async mintRealtimeEphemeralToken({ provider = "openai", model, voice = "alloy" } = {}) {
    const cleanProv = String(provider || "openai").toLowerCase();
    if (cleanProv === "gemini") {
      const apiKey = String(this.env.GEMINI_API_KEY || "").trim();
      if (!apiKey) {
        return {
          ok: false,
          code: "MISSING_API_KEY",
          provider: "gemini",
          fallbackMode: "l2-cascaded",
          error: "未配置 GEMINI_API_KEY，已自动降级为 L2 级联流式语音",
        };
      }
      return {
        ok: true,
        provider: "gemini",
        model: model || "gemini-2.5-flash-native-audio-preview",
        wsEndpoint: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
        sessionHint: "host-brokered",
        expiresAt: Date.now() + 600_000,
      };
    }

    const apiKey = String(this.env.OPENAI_API_KEY || "").trim();
    if (!apiKey) {
      return {
        ok: false,
        code: "MISSING_API_KEY",
        provider: "openai",
        fallbackMode: "l2-cascaded",
        error: "未配置 OPENAI_API_KEY，已自动降级为 L2 级联流式语音",
      };
    }

    const targetModel = model || "gpt-realtime";
    try {
      const res = await this.fetchImpl("https://api.openai.com/v1/realtime/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model: targetModel, voice }),
      });
      if (!res.ok) {
        const bodyTxt = await res.text().catch(() => "");
        return {
          ok: false,
          code: "REALTIME_MINT_FAILED",
          provider: "openai",
          fallbackMode: "l2-cascaded",
          error: `签发短效 Token 失败 (HTTP ${res.status}): ${bodyTxt.slice(0, 120)}`,
        };
      }
      const json = await res.json();
      return {
        ok: true,
        provider: "openai",
        model: json.model || targetModel,
        ephemeralToken: json.client_secret?.value || null,
        expiresAt: json.client_secret?.expires_at || (Math.floor(Date.now() / 1000) + 60),
      };
    } catch (err) {
      return {
        ok: false,
        code: "REALTIME_MINT_ERROR",
        provider: "openai",
        fallbackMode: "l2-cascaded",
        error: String(err?.message || err),
      };
    }
  }

  async handleUtterance({ voiceSessionId, transcript, t0AudioEnd = Date.now(), target = "auto" } = {}) {
    let sess = this.sessions.get(String(voiceSessionId || ""));
    if (!sess) {
      const created = this.startSession({});
      sess = this.sessions.get(created.voiceSessionId);
    }

    const cleanText = String(transcript || "").trim();
    const t1AsrDone = Date.now();
    const inb = this.inbox ? await this.inbox.getInbox() : { items: [] };
    const groups = this.botGroup ? this.botGroup.listGroups() : [];
    const parsed = parseFastVoiceCommand(cleanText, {
      topAsk: inb.items.find((i) => i.group === "decide") || null,
      groups,
    });
    const t2RouteDone = Date.now();

    if (parsed.matched && parsed.safeToAutoExecute) {
      let spoken = "已执行指令";
      let execResult = null;
      if (parsed.intent === "answer_ask" && parsed.params?.id) {
        execResult = await this.inbox.answerItem({
          ref: parsed.params.id,
          value: parsed.params.value,
          by: "voice",
        });
        spoken = parsed.params.value === "rejected" ? "已拒绝该高危或审批请求" : "已放行该低危请求";
      } else if (parsed.intent === "stop_active") {
        const res = sess.activeTurnSessionKey
          ? this.agentHub.cancelTurn({ sessionKey: sess.activeTurnSessionKey, turnToken: sess.activeTurnToken })
          : { ok: true };
        execResult = res;
        spoken = "已停止当前任务";
      } else if (parsed.intent === "add_todo") {
        execResult = this.hud.addTodo({ text: parsed.params.text });
        spoken = `已记录待办：${parsed.params.text}`;
      } else if (parsed.intent === "add_note") {
        execResult = this.hud.addNote({ body: parsed.params.text });
        spoken = `已保存便签：${parsed.params.text}`;
      } else if (parsed.intent === "query_quotas") {
        execResult = await this.hud.listQuotas();
        const cnt = execResult?.providers?.length ?? 0;
        spoken = `已同步 ${cnt} 个算力渠道额度`;
      } else if (parsed.intent === "query_sessions") {
        execResult = await this.hud.listSessions();
        const running = (execResult?.sessions ?? []).filter((s) => s.state === "running").length;
        spoken = `当前共有 ${execResult?.total ?? 0} 个会话，其中 ${running} 个正在运行`;
      } else if (parsed.intent === "switch_group") {
        sess.groupId = parsed.params.groupId;
        spoken = `已切换到项目群 ${parsed.params.name}`;
      } else if (parsed.intent === "no_pending_ask") {
        spoken = "当前没有待审批项";
      }

      const t5AudioOut = Date.now();
      const telemetry = {
        track: "l0-grammar",
        t0AudioEnd,
        t1AsrDone,
        t2RouteDone,
        t5AudioOut,
        l0Ms: Math.max(0, t2RouteDone - t1AsrDone),
        totalMs: Math.max(0, t5AudioOut - t0AudioEnd),
      };
      sess.metrics.push(telemetry);
      if (sess.metrics.length > 40) sess.metrics.shift();
      this.onEvent?.({
        type: "voice.tts.chunk",
        voiceSessionId: sess.voiceSessionId,
        epoch: sess.epoch,
        text: spoken,
        track: "l0-grammar",
        final: true,
      });
      return { ok: true, voiceSessionId: sess.voiceSessionId, track: "l0-grammar", intent: parsed.intent, spoken, result: execResult, telemetry };
    }

    if (target === "pip" || /^小鹊[,，:：\s]?/.test(cleanText)) {
      const petRes = await this.hud.handlePetChat({ text: cleanText.replace(/^小鹊[,，:：\s]?/, "") });
      const spoken = speakableText(petRes?.reply || "啾！");
      const t5AudioOut = Date.now();
      const telemetry = {
        track: "l2-pet",
        t0AudioEnd,
        t1AsrDone,
        t2RouteDone,
        t5AudioOut,
        routeMs: Math.max(0, t2RouteDone - t1AsrDone),
        totalMs: Math.max(0, t5AudioOut - t0AudioEnd),
      };
      sess.metrics.push(telemetry);
      if (sess.metrics.length > 40) sess.metrics.shift();
      this.onEvent?.({
        type: "voice.tts.chunk",
        voiceSessionId: sess.voiceSessionId,
        epoch: sess.epoch,
        text: spoken,
        action: petRes?.action || null,
        track: "l2-pet",
        final: true,
      });
      return {
        ok: true,
        voiceSessionId: sess.voiceSessionId,
        track: "l2-pet",
        reply: petRes?.reply || "",
        action: petRes?.action || null,
        spoken,
        telemetry,
      };
    }

    // L2 Cascaded Agent Turn
    sess.textBuf = "";
    sess.currentClock = {
      track: "l2-cascaded",
      t0AudioEnd,
      t1AsrDone,
      t2RouteDone,
      t3FirstToken: null,
      t4TtsChunk: null,
    };
    const turn = this.agentHub.sendTurn({
      sessionKey: sess.sessionKey,
      botId: sess.botId,
      groupId: sess.groupId,
      prompt: cleanText,
    });
    sess.activeTurnSessionKey = turn.sessionKey;
    sess.activeTurnToken = turn.turnToken;

    return {
      ok: true,
      voiceSessionId: sess.voiceSessionId,
      track: "l2-cascaded",
      sessionKey: turn.sessionKey,
      turnToken: turn.turnToken,
      epoch: sess.epoch,
      telemetry: sess.currentClock,
    };
  }

  onAgentEvent(ev) {
    if (!ev || !ev.sessionKey) return;
    for (const sess of this.sessions.values()) {
      if (sess.activeTurnSessionKey !== ev.sessionKey || sess.activeTurnToken !== ev.turnToken) continue;

      if (ev.type === "agent.delta" && ev.text) {
        if (sess.currentClock && !sess.currentClock.t3FirstToken) {
          sess.currentClock.t3FirstToken = Date.now();
        }
        sess.textBuf += ev.text;
        const { chunks, remainder } = extractSpeakableChunks(sess.textBuf, { flush: false, minChars: 8 });
        sess.textBuf = remainder;
        for (const chunk of chunks) {
          if (sess.currentClock && !sess.currentClock.t4TtsChunk) {
            sess.currentClock.t4TtsChunk = Date.now();
          }
          this.onEvent?.({
            type: "voice.tts.chunk",
            voiceSessionId: sess.voiceSessionId,
            epoch: sess.epoch,
            text: chunk,
            track: "l2-cascaded",
            final: false,
          });
        }
      } else if (ev.type === "turn.done" || ev.type === "turn.cancelled" || ev.type === "turn.error") {
        if (ev.type === "turn.done") {
          const { chunks } = extractSpeakableChunks(sess.textBuf, { flush: true, minChars: 1 });
          sess.textBuf = "";
          for (const chunk of chunks) {
            this.onEvent?.({
              type: "voice.tts.chunk",
              voiceSessionId: sess.voiceSessionId,
              epoch: sess.epoch,
              text: chunk,
              track: "l2-cascaded",
              final: false,
            });
          }
        } else {
          sess.textBuf = "";
        }
        if (sess.currentClock) {
          sess.currentClock.t5AudioOut = Date.now();
          sess.metrics.push({ ...sess.currentClock });
          if (sess.metrics.length > 40) sess.metrics.shift();
          sess.currentClock = null;
        }
        sess.activeTurnToken = null;
        this.onEvent?.({
          type: "voice.turn.done",
          voiceSessionId: sess.voiceSessionId,
          epoch: sess.epoch,
          outcome: ev.type,
        });
      }
    }
  }

  bargeIn({ voiceSessionId } = {}) {
    const sess = this.sessions.get(String(voiceSessionId || ""));
    if (!sess) return { ok: false, code: "VOICE_SESSION_NOT_FOUND" };
    sess.epoch += 1;
    sess.textBuf = "";
    let cancelled = null;
    if (sess.activeTurnSessionKey && sess.activeTurnToken) {
      cancelled = this.agentHub.cancelTurn({
        sessionKey: sess.activeTurnSessionKey,
        turnToken: sess.activeTurnToken,
      });
      sess.activeTurnToken = null;
    }
    this.onEvent?.({
      type: "voice.tts.flush",
      voiceSessionId: sess.voiceSessionId,
      epoch: sess.epoch,
      reason: "barge_in",
    });
    return { ok: true, voiceSessionId: sess.voiceSessionId, epoch: sess.epoch, cancelled };
  }

  getMetrics(voiceSessionId) {
    const sess = this.sessions.get(String(voiceSessionId || ""));
    if (!sess) return { ok: false, metrics: [] };
    return { ok: true, voiceSessionId: sess.voiceSessionId, epoch: sess.epoch, metrics: sess.metrics };
  }

  stopSession(voiceSessionId) {
    const existed = this.sessions.delete(String(voiceSessionId || ""));
    return { ok: existed };
  }
}
