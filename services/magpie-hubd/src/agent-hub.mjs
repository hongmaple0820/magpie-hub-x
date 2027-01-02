import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const ENGINE_COMMANDS = Object.freeze({
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  opencode: "opencode",
  dsh: "dsh",
  qwen: "qwen",
  kestrel: "kestrel",
  "custom-acp": "opencode",
});

/**
 * Pure shell:false command builder for supported local Agent CLIs.
 */
export function buildAgentCommand({
  engine = "claude",
  prompt = "",
  modelId = "cli-default",
  resumeSessionId = null,
  forkFromSessionId = null,
  mcpConfigPath = null,
} = {}) {
  const cleanEngine = String(engine || "claude").toLowerCase();
  const cmd = ENGINE_COMMANDS[cleanEngine] || "claude";
  const textPrompt = String(prompt ?? "");
  const hasCustomModel = Boolean(modelId && modelId !== "cli-default");

  if (cleanEngine === "claude") {
    const args = ["-p", textPrompt, "--output-format", "stream-json", "--verbose"];
    const targetSession = forkFromSessionId || resumeSessionId;
    if (targetSession) args.push("--resume", String(targetSession));
    if (forkFromSessionId) args.push("--fork-session");
    if (hasCustomModel) args.push("--model", String(modelId));
    if (mcpConfigPath) args.push("--mcp-config", String(mcpConfigPath));
    return { cmd, args };
  }

  if (cleanEngine === "codex") {
    const args = ["exec", "--json"];
    if (hasCustomModel) args.push("--model", String(modelId));
    args.push(textPrompt);
    return { cmd, args };
  }

  if (cleanEngine === "gemini") {
    const args = ["-p", textPrompt, "--output-format", "stream-json"];
    if (hasCustomModel) args.push("-m", String(modelId));
    return { cmd, args };
  }

  if (cleanEngine === "opencode") {
    const args = ["run", textPrompt];
    if (hasCustomModel) args.push("-m", String(modelId));
    return { cmd, args };
  }

  if (cleanEngine === "kestrel") {
    const args = ["chat", textPrompt];
    if (resumeSessionId) args.push("--session", String(resumeSessionId));
    if (hasCustomModel) args.push("--model", String(modelId));
    return { cmd, args };
  }

  return { cmd, args: ["-p", textPrompt] };
}

/**
 * Normalize CLI stdout lines (Claude stream-json / Codex jsonl / plain text)
 * into clean AgentHub event payloads.
 */
export function parseStreamLine(engine, rawLine) {
  const line = String(rawLine || "").trim();
  if (!line) return null;

  if (line.startsWith("{")) {
    try {
      const obj = JSON.parse(line);
      const t = obj.type || "";
      if (t === "content_block_delta" && obj.delta?.text) {
        return { kind: "delta", text: String(obj.delta.text), sessionId: obj.session_id || null };
      }
      if (t === "assistant" && Array.isArray(obj.message?.content)) {
        const parts = obj.message.content;
        for (const p of parts) {
          if (p.type === "tool_use") {
            return { kind: "tool.call", toolName: String(p.name || "tool"), input: p.input || {}, sessionId: obj.session_id || null };
          }
        }
        const text = parts.filter((p) => p.type === "text").map((p) => p.text || "").join("");
        if (text) return { kind: "delta", text, sessionId: obj.session_id || null };
      }
      if (t === "tool_use" || t === "item.started") {
        return { kind: "tool.call", toolName: String(obj.name || obj.item?.type || "tool"), sessionId: obj.session_id || null };
      }
      if (t === "tool_result" || t === "item.completed") {
        return { kind: "tool.result", text: String(obj.output || obj.item?.text || ""), sessionId: obj.session_id || null };
      }
      if (t === "result") {
        return { kind: "meta", text: String(obj.result || ""), sessionId: obj.session_id || null };
      }
      if (typeof obj.text === "string" && obj.text) {
        return { kind: "delta", text: obj.text, sessionId: obj.session_id || null };
      }
      return { kind: "meta", rawType: t || engine, sessionId: obj.session_id || null };
    } catch {
      // Fall through to plain-text delta
    }
  }

  return { kind: "delta", text: line };
}

function defaultSpawnRunner({ cmd, args, cwd }) {
  return spawn(cmd, args, {
    cwd: cwd || process.cwd(),
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Host-owned live execution runtime (dsh-Go AgentHub cleanroom architecture):
 * - Owns active process handle, turn queue, monotonic event ring buffer (for gap-free catch-up),
 *   clientMessageId idempotency, and (instanceId, turnToken) fenced cancellation.
 */
export class AgentHub {
  constructor({ botGroup = null, onEvent = null, spawnRunner = defaultSpawnRunner, kestrelSender = null, maxEventsPerSession = 500 } = {}) {
    this.botGroup = botGroup;
    this.onEvent = onEvent;
    this.spawnRunner = spawnRunner;
    this.kestrelSender = kestrelSender;
    this.maxEventsPerSession = maxEventsPerSession;
    this.sessions = new Map(); // sessionKey -> state
    this.clientMsgCache = new Map(); // clientMessageId -> accepted summary
  }

  #getOrCreateSession(sessionKey) {
    let st = this.sessions.get(sessionKey);
    if (!st) {
      st = {
        sessionKey,
        status: "idle",
        instanceId: null,
        turnToken: null,
        botId: null,
        groupId: null,
        child: null,
        queue: [],
        events: [],
        nextSeq: 1,
      };
      this.sessions.set(sessionKey, st);
    }
    return st;
  }

  #appendEvent(st, payload) {
    const ev = {
      sessionKey: st.sessionKey,
      seq: st.nextSeq++,
      ts: Date.now(),
      ...payload,
    };
    st.events.push(ev);
    if (st.events.length > this.maxEventsPerSession) {
      st.events.splice(0, st.events.length - this.maxEventsPerSession);
    }
    this.onEvent?.(ev);
    return ev;
  }

  sendTurn({
    sessionKey = "default",
    botId = null,
    groupId = null,
    engine = "claude",
    modelId = "cli-default",
    modelOverride = null,
    prompt = "",
    workspacePath = "",
    clientMessageId = null,
    resumeSessionId = null,
    forkFromSessionId = null,
    mcpConfigPath = null,
  } = {}) {
    const key = String(sessionKey || "default");
    if (clientMessageId && this.clientMsgCache.has(clientMessageId)) {
      return { deduplicated: true, ...this.clientMsgCache.get(clientMessageId) };
    }

    const st = this.#getOrCreateSession(key);
    const bot = botId && this.botGroup ? this.botGroup.getBot(botId) : null;
    const resolvedEngine = bot?.engine || engine;
    const cleanOverride = typeof modelOverride === "string" ? modelOverride.trim() : "";
    const resolvedModel = cleanOverride && cleanOverride !== "cli-default"
      ? cleanOverride
      : (bot?.modelId || modelId);
    const resolvedCwd = workspacePath || bot?.defaultWorkspace || process.cwd();

    const turnReq = {
      botId: bot?.id || botId || null,
      groupId: groupId || null,
      engine: resolvedEngine,
      modelId: resolvedModel,
      prompt: String(prompt ?? ""),
      workspacePath: resolvedCwd,
      resumeSessionId,
      forkFromSessionId,
      mcpConfigPath,
      clientMessageId,
    };

    if (st.status === "running") {
      st.queue.push(turnReq);
      const queuedRes = {
        ok: true,
        sessionKey: key,
        status: "queued",
        queueLength: st.queue.length,
        instanceId: st.instanceId,
        turnToken: st.turnToken,
      };
      if (clientMessageId) this.clientMsgCache.set(clientMessageId, queuedRes);
      return queuedRes;
    }

    const started = this.#startTurnNow(st, turnReq);
    if (clientMessageId) this.clientMsgCache.set(clientMessageId, started);
    return started;
  }

  #startTurnNow(st, turnReq) {
    const instanceId = "inst_" + randomUUID().slice(0, 8);
    const turnToken = "turn_" + randomUUID().slice(0, 10);
    st.status = "running";
    st.instanceId = instanceId;
    st.turnToken = turnToken;
    st.botId = turnReq.botId;
    st.groupId = turnReq.groupId;

    const useKestrelSender =
      String(turnReq.engine || "").toLowerCase() === "kestrel" && typeof this.kestrelSender === "function";
    this.#appendEvent(st, {
      type: "turn.started",
      instanceId,
      turnToken,
      botId: turnReq.botId,
      groupId: turnReq.groupId,
      engine: turnReq.engine,
    });

    let buf = "";
    let fullText = "";
    let settled = false;

    const finishTurn = (outcome, extra = {}) => {
      if (settled) return;
      settled = true;
      const isCurrent = st.turnToken === turnToken;
      if (isCurrent) {
        st.child = null;
        st.status = "idle";
        st.turnToken = null;
      }

      if (outcome === "done" && turnReq.groupId && turnReq.botId && this.botGroup && fullText.trim()) {
        try {
          const posted = this.botGroup.postRoomMessage({
            groupId: turnReq.groupId,
            senderKind: "bot",
            senderId: turnReq.botId,
            mode: "visible",
            text: fullText.trim(),
          });
          this.#appendEvent(st, { type: "room.synced", instanceId, turnToken, messageId: posted.messageId });
        } catch {
          // Ignore room sync errors if group was deleted mid-turn
        }
      }

      this.#appendEvent(st, {
        type: outcome === "done" ? "turn.done" : outcome === "cancelled" ? "turn.cancelled" : "turn.error",
        instanceId,
        turnToken,
        botId: turnReq.botId,
        text: fullText,
        ...extra,
      });

      if (isCurrent && st.queue.length > 0) {
        const nextReq = st.queue.shift();
        this.#startTurnNow(st, nextReq);
      }
    };

    if (useKestrelSender) {
      const ac = new AbortController();
      st.child = { kill: () => ac.abort() };
      Promise.resolve()
        .then(() =>
          this.kestrelSender({
            sessionId: turnReq.resumeSessionId || undefined,
            text: turnReq.prompt,
            model: turnReq.modelId !== "cli-default" ? turnReq.modelId : undefined,
            signal: ac.signal,
          }),
        )
        .then((res) => {
          if (st.cancelledToken === turnToken || ac.signal.aborted) {
            finishTurn("cancelled", { reason: "user_cancelled" });
            return;
          }
          if (!res?.ok) {
            finishTurn("error", { error: String(res?.error || "Kestrel message delivery failed") });
            return;
          }
          const replyText = String(res.reply ?? "");
          if (replyText) {
            fullText += replyText;
            this.#appendEvent(st, {
              type: "agent.delta",
              instanceId,
              turnToken,
              botId: turnReq.botId,
              kind: "delta",
              text: replyText,
              sessionId: res.sessionId || turnReq.resumeSessionId || null,
            });
          }
          finishTurn("done", { code: 0, sessionId: res.sessionId || turnReq.resumeSessionId || null });
        })
        .catch((err) => {
          if (st.cancelledToken === turnToken || ac.signal.aborted || err?.name === "AbortError") {
            finishTurn("cancelled", { reason: "user_cancelled" });
          } else {
            finishTurn("error", { error: String(err?.message || err) });
          }
        });
      return {
        ok: true,
        sessionKey: st.sessionKey,
        status: "running",
        instanceId,
        turnToken,
      };
    }

    const { cmd, args } = buildAgentCommand(turnReq);
    const child = this.spawnRunner({ cmd, args, cwd: turnReq.workspacePath, sessionKey: st.sessionKey, turnReq });
    st.child = child;

    const handleChunk = (chunk) => {
      buf += String(chunk || "");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseStreamLine(turnReq.engine, line);
        if (!parsed) continue;
        if (parsed.kind === "delta" && parsed.text) fullText += parsed.text;
        else if (parsed.kind === "meta" && parsed.text && !fullText) fullText = parsed.text;
        this.#appendEvent(st, {
          type: `agent.${parsed.kind}`,
          instanceId,
          turnToken,
          botId: turnReq.botId,
          ...parsed,
        });
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", (errBuf) => {
      const msg = String(errBuf || "").trim();
      if (msg) {
        this.#appendEvent(st, { type: "agent.stderr", instanceId, turnToken, text: msg });
      }
    });
    child.once("error", (err) => finishTurn("error", { error: String(err?.message || err) }));
    child.once("exit", (code, signal) => {
      if (buf.trim()) {
        const parsed = parseStreamLine(turnReq.engine, buf);
        if (parsed?.kind === "delta" && parsed.text) fullText += parsed.text;
      }
      if (signal === "SIGTERM" || signal === "SIGKILL" || st.cancelledToken === turnToken) {
        finishTurn("cancelled", { code, signal });
      } else if (code === 0 || code === null) {
        finishTurn("done", { code: 0 });
      } else {
        finishTurn("error", { code, error: `Agent exited with code ${code}` });
      }
    });

    return {
      ok: true,
      sessionKey: st.sessionKey,
      status: "running",
      instanceId,
      turnToken,
    };
  }

  cancelTurn({ sessionKey = "default", turnToken = null, clearQueue = false } = {}) {
    const st = this.sessions.get(String(sessionKey || "default"));
    if (!st || st.status !== "running" || !st.child) {
      return { ok: false, code: "NO_ACTIVE_TURN", error: "当前无运行中任务" };
    }
    if (turnToken && st.turnToken !== turnToken) {
      return { ok: false, code: "TURN_TOKEN_MISMATCH", error: "turnToken 已过期，取消被围栏拒绝" };
    }
    if (clearQueue) st.queue.length = 0;
    st.cancelledToken = st.turnToken;
    const prevToken = st.turnToken;
    st.status = "idle";
    st.turnToken = null;
    try { st.child.kill("SIGTERM"); } catch {}
    st.child = null;
    this.#appendEvent(st, { type: "turn.cancelled", instanceId: st.instanceId, turnToken: prevToken, reason: "user_cancelled" });
    if (st.queue.length > 0 && !clearQueue) {
      const nextReq = st.queue.shift();
      this.#startTurnNow(st, nextReq);
    }
    return { ok: true, cancelledTurnToken: prevToken };
  }

  steerTurn({ sessionKey = "default", mode = "queue", ...rest } = {}) {
    const key = String(sessionKey || "default");
    if (mode === "interrupt") {
      const st = this.sessions.get(key);
      if (st?.status === "running") {
        this.cancelTurn({ sessionKey: key, turnToken: st.turnToken, clearQueue: false });
      }
    }
    return this.sendTurn({ sessionKey: key, ...rest });
  }

  getEventsSince(sessionKey = "default", sinceSeq = 0) {
    const st = this.sessions.get(String(sessionKey || "default"));
    if (!st) return { events: [], latestSeq: 0, truncated: false, status: "idle" };
    const minStored = st.events.length > 0 ? st.events[0].seq : st.nextSeq;
    const truncated = sinceSeq > 0 && sinceSeq < minStored - 1;
    const events = st.events.filter((e) => e.seq > sinceSeq);
    return {
      events,
      latestSeq: st.nextSeq - 1,
      truncated,
      status: st.status,
      instanceId: st.instanceId,
      turnToken: st.turnToken,
      queueLength: st.queue.length,
    };
  }

  listActiveTurns() {
    const out = [];
    for (const st of this.sessions.values()) {
      if (st.status === "running" || st.queue.length > 0) {
        out.push({
          sessionKey: st.sessionKey,
          status: st.status,
          instanceId: st.instanceId,
          turnToken: st.turnToken,
          botId: st.botId,
          groupId: st.groupId,
          queueLength: st.queue.length,
          latestSeq: st.nextSeq - 1,
        });
      }
    }
    return out;
  }

  dispose() {
    for (const st of this.sessions.values()) {
      st.queue.length = 0;
      if (st.child) {
        st.cancelledToken = st.turnToken;
        try { st.child.kill("SIGTERM"); } catch {}
        st.child = null;
      }
      st.status = "idle";
      st.turnToken = null;
    }
  }
}
