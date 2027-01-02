import http from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import {
  CAPABILITIES,
  CLOSE_CODES,
  MAX_FRAME_BYTES,
  MIN_COMPAT_VERSION,
  PROTOCOL_VERSION,
  SealedChannel,
  computeDH,
  createMinimalWsServer,
  deriveSessionKeys,
  encodeWristPacket,
  generateX25519KeyPair,
} from "../../../packages/protocol/src/index.mjs";
import { DeviceRegistry, defaultHubDataDir } from "./device-registry.mjs";
import { BotGroupEngine } from "./bot-group-engine.mjs";
import { UnifiedInboxEngine } from "./inbox-engine.mjs";
import { createHudAdapter } from "./hud-adapter.mjs";
import { parseFastVoiceCommand } from "./voice-grammar.mjs";
import { createTransportManager } from "./transport-manager.mjs";
import { createLoopbackMcpServer } from "./loopback-mcp.mjs";
import { AgentHub } from "./agent-hub.mjs";
import { VoiceSessionManager } from "./voice-session.mjs";
import {
  createCheckpoint,
  createWorktree,
  getGitDiff,
  listCheckpoints,
  listTree,
  listWorktrees,
  readFilePreview,
  removeWorktree,
  restoreCheckpoint,
  uploadChunk,
} from "./workspace-manager.mjs";

export async function createHubServer({
  dataDir = defaultHubDataDir(),
  hudLibDir,
  bundledHudModules = null,
  channelDirOverride,
  directHost = "127.0.0.1",
  directPort = 0,
  relayUrl = null,
  transportOptions = {},
  enableLoopbackMcp = true,
  syncPcCollab = false,
  agentSpawnRunner,
  heartbeatMs = 5000,
} = {}) {
  const registry = new DeviceRegistry({ dbPath: join(dataDir, "hub.sqlite") });
  const botGroup = new BotGroupEngine({ dbPath: join(dataDir, "coordination.sqlite") });
  const hud = await createHudAdapter({ hudLibDir, channelDirOverride, bundledHudModules });
  const inbox = new UnifiedInboxEngine({ hudAdapter: hud, botGroupEngine: botGroup });

  const bootId = randomUUID().slice(0, 12);
  const localControlToken = randomBytes(24).toString("hex");
  const lockFilePath = join(dataDir, "hubd.lock");
  let seqCounter = 0;
  const activeSessions = new Set(); // { deviceId, sendEvent }
  let relayWs = null;
  let relayStop = false;
  let directWss = null;
  let directHttp = null;
  let actualDirectPort = directPort;
  let heartbeatTimer = null;
  let mcpConfigPath = null;
  let cachedProbe = null;
  let cachedProbeAt = 0;
  let probeRefreshScheduled = false;
  const PROBE_CACHE_TTL_MS = 60_000;
  const SNAPSHOT_TTL_MS = 1500;
  const snapshotCache = new Map();
  const snapshotInFlight = new Map();

  function invalidateSnapshotCache() {
    snapshotCache.clear();
  }

  async function buildSnapshot(period, scope, force = false) {
    const cacheKey = `${period}|${scope}`;
    const now = Date.now();
    if (!force) {
      const hit = snapshotCache.get(cacheKey);
      if (hit && now - hit.at < SNAPSHOT_TTL_MS) {
        return hit.data;
      }
      if (snapshotInFlight.has(cacheKey)) {
        return snapshotInFlight.get(cacheKey);
      }
    }
    const work = (async () => {
      const [sess, quotas, inb, intel] = await Promise.all([
        hud.listSessions(),
        hud.listQuotas(),
        inbox.getInbox(),
        hud.getIntelSnapshot().catch(() => null),
      ]);
      const tokens = hud.tokenUsage(period, { scope });
      const data = {
        bootId,
        seq: seqCounter,
        snapshotAt: Date.now(),
        hostId: registry.identity.hostId,
        hostName: registry.identity.hostName,
        fingerprint: registry.identity.fingerprint,
        os: process.platform,
        sessions: sess?.sessions ?? [],
        totalSessions: sess?.total ?? 0,
        activeTurns: agentHub.listActiveTurns(),
        transportStatus: transport.getSanitizedStatus(),
        quotas,
        tokens,
        intel,
        inbox: inb,
        bots: botGroup.listBots(),
        groups: botGroup.listGroups(),
        todos: hud.listTodos(),
        notes: hud.listNotes({ archived: false }),
        settings: hud.readSettings(),
        kestrel: hud.kestrelStatus?.() ?? { configured: false, online: false, url: null, sessionCount: 0, askCount: 0 },
      };
      snapshotCache.set(cacheKey, { at: Date.now(), data });
      return data;
    })();
    snapshotInFlight.set(cacheKey, work);
    try {
      return await work;
    } finally {
      snapshotInFlight.delete(cacheKey);
    }
  }

  function scheduleProbeRefresh() {
    if (probeRefreshScheduled) return;
    probeRefreshScheduled = true;
    const t = setTimeout(() => {
      probeRefreshScheduled = false;
      try {
        cachedProbe = transport.probe();
        cachedProbeAt = Date.now();
      } catch {}
    }, 10);
    t.unref?.();
  }

  function getCachedProbe(force = false) {
    const now = Date.now();
    if (force) {
      cachedProbe = transport.probe();
      cachedProbeAt = now;
      return cachedProbe;
    }
    if (cachedProbe) {
      if (now - cachedProbeAt >= PROBE_CACHE_TTL_MS) {
        scheduleProbeRefresh();
      }
      return cachedProbe;
    }
    scheduleProbeRefresh();
    return null;
  }

  function broadcastEncrypted(event, data) {
    seqCounter += 1;
    const msg = { type: "event", bootId, seq: seqCounter, event, data, ts: Date.now() };
    for (const sess of [...activeSessions]) {
      try {
        sess.sendEncrypted(msg);
      } catch {
        activeSessions.delete(sess);
      }
    }
  }

  const transport = createTransportManager({
    localPort: directPort,
    relayUrl,
    ...transportOptions,
  });

  const loopbackMcp = enableLoopbackMcp
    ? createLoopbackMcpServer({
        botGroup,
        onEvent: (event, data) => {
          broadcastEncrypted(event, data);
        },
      })
    : null;

  const agentHub = new AgentHub({
    botGroup,
    spawnRunner: agentSpawnRunner,
    kestrelSender: (args) => hud.sendKestrelMessage(args),
    onEvent: (ev) => {
      voiceMgr.onAgentEvent(ev);
      broadcastEncrypted("agent.event", ev);
    },
  });

  const voiceMgr = new VoiceSessionManager({
    agentHub,
    inbox,
    botGroup,
    hud,
    onEvent: (ev) => {
      broadcastEncrypted(ev.type, ev);
    },
  });

  async function handleRpc(method, params = {}, ctx = {}) {
    switch (method) {
      case "hello":
        return {
          protocolVersion: PROTOCOL_VERSION,
          minCompatVersion: MIN_COMPAT_VERSION,
          capabilities: CAPABILITIES,
          hostId: registry.identity.hostId,
          hostName: registry.identity.hostName,
          bootId,
          seq: seqCounter,
        };

      case "hud.snapshot":
        return buildSnapshot(
          params.period || "24h",
          params.scope || "all",
          Boolean(params.force),
        );

      case "inbox.list":
        return inbox.getInbox();

      case "inbox.answer": {
        const res = await inbox.answerItem({
          id: params.id,
          ref: params.ref,
          value: params.value,
          feedback: params.feedback,
          by: params.by || ctx.platform || "mobile",
          biometricVerified: Boolean(params.biometricVerified),
        });
        if (res?.ok) {
          invalidateSnapshotCache();
          broadcastEncrypted("inbox.changed", await inbox.getInbox());
        }
        return res;
      }

      case "sessions.list":
        return hud.listSessions();

      case "sessions.start": {
        const listing = await hud.listSessions();
        const messaging = hud.createMessaging();
        const res = await messaging.start(params, {
          allSessions: listing.sessions,
          startFolders: listing.startFolders,
        });
        if (res?.sessionId) {
          botGroup.registerSession({
            sessionId: res.sessionId,
            engine: params.client || "claude",
            title: String(params.text || params.client || "New Session").slice(0, 60),
            workspacePath: params.folder || "",
          });
          invalidateSnapshotCache();
        }
        return res;
      }

      case "sessions.send": {
        const listing = await hud.listSessions();
        const messaging = hud.createMessaging();
        const res = await messaging.send(
          { to: params.to, text: params.text, replyTo: params.replyTo },
          { allSessions: listing.sessions },
        );
        invalidateSnapshotCache();
        return res;
      }

      case "sessions.register": {
        const r = botGroup.registerSession(params);
        invalidateSnapshotCache();
        return r;
      }

      case "sessions.fork": {
        const r = botGroup.forkSession(params);
        invalidateSnapshotCache();
        return r;
      }

      case "sessions.delete": {
        const r = botGroup.deleteSessionRecord(params.sessionId);
        invalidateSnapshotCache();
        return r;
      }

      case "sessions.tree":
        return { tree: botGroup.getSessionTree() };

      // ── Workspaces (Git Worktree & Folder + Files + Diff + Checkpoints) ──
      case "workspaces.tree":
        return listTree(params.root, params.relDir || ".", { depth: params.depth ?? 2 });

      case "workspaces.file":
        return readFilePreview(params.root, params.relPath, params.maxBytes ?? 65536);

      case "workspaces.upload":
        return uploadChunk(params);

      case "workspaces.diff":
        return getGitDiff(params.root);

      case "workspaces.worktrees":
        return listWorktrees(params.root);

      case "workspaces.worktree.create":
        return createWorktree(params.root, params);

      case "workspaces.worktree.remove":
        return removeWorktree(params.root, params.targetDir);

      case "workspaces.checkpoint.create":
        return createCheckpoint(params.root, params);

      case "workspaces.checkpoint.list":
        return { checkpoints: listCheckpoints(params.root, params.sessionId) };

      case "workspaces.checkpoint.restore":
        return restoreCheckpoint(params.root, params);

      // ── Multi-Bot & Multi-Group Collaboration ──
      case "bots.list":
        return { bots: botGroup.listBots() };

      case "bots.create": {
        const bot = botGroup.createBot(params);
        if (syncPcCollab) hud.mirrorBotToPc?.(bot);
        invalidateSnapshotCache();
        return { bot };
      }

      case "bots.update": {
        const bot = botGroup.updateBot(params.id, params.patch || {});
        invalidateSnapshotCache();
        return { bot };
      }

      case "bots.delete": {
        const r = botGroup.deleteBot(params.id);
        invalidateSnapshotCache();
        return r;
      }

      case "groups.list":
        return { groups: botGroup.listGroups() };

      case "groups.create": {
        const group = botGroup.createGroup(params);
        if (syncPcCollab) hud.mirrorGroupToPc?.(group);
        invalidateSnapshotCache();
        return { group };
      }

      case "groups.dm": {
        const group = botGroup.getOrCreateDmGroup(params.botId);
        invalidateSnapshotCache();
        return { group };
      }

      case "collab.sync_pc": {
        const pcState = hud.getPcCollabState?.();
        const pulled = pcState ? botGroup.syncFromExternal(pcState) : { importedBots: 0, importedGroups: 0 };
        let pushedBots = 0;
        let pushedGroups = 0;
        for (const b of botGroup.listBots()) {
          if (hud.mirrorBotToPc?.(b)) pushedBots += 1;
        }
        for (const g of botGroup.listGroups()) {
          if (!String(g.id).startsWith("dm_") && hud.mirrorGroupToPc?.(g)) pushedGroups += 1;
        }
        invalidateSnapshotCache();
        return { ok: true, ...pulled, pushedBots, pushedGroups, bots: botGroup.listBots(), groups: botGroup.listGroups() };
      }

      case "groups.members.add": {
        const group = botGroup.addGroupMember(params.groupId, params.botId);
        invalidateSnapshotCache();
        return { group };
      }

      case "groups.messages":
        return { messages: botGroup.listRoomMessages(params.groupId, params.limit || 100) };

      case "groups.post": {
        const res = botGroup.postRoomMessage(params);
        invalidateSnapshotCache();
        broadcastEncrypted("room.message", { groupId: params.groupId, ...res });
        let dispatched = [];
        if (params.dispatch === true && Array.isArray(res.wakeTargets) && res.wakeTargets.length > 0) {
          const grp = botGroup.getGroup(params.groupId);
          const modelOverride = typeof params.modelOverride === "string" ? params.modelOverride.trim() : null;
          dispatched = res.wakeTargets.map((botId) =>
            agentHub.sendTurn({
              sessionKey: `grp_${params.groupId}_bot_${botId}`,
              botId,
              groupId: params.groupId,
              modelOverride,
              prompt: params.text,
              workspacePath: grp?.workspacePath || "",
              mcpConfigPath,
            }),
          );
        }
        return { ...res, dispatched };
      }

      case "groups.delegate": {
        const res = botGroup.delegateWork(params);
        if (!res.ok && res.code === "CHAIN_STALLED_PAUSED") {
          broadcastEncrypted("inbox.changed", await inbox.getInbox());
        }
        return res;
      }

      case "groups.settle":
        return botGroup.settleWork(params);

      case "groups.resume": {
        const grp = botGroup.resumeGroupChain(params.groupId);
        broadcastEncrypted("inbox.changed", await inbox.getInbox());
        return { group: grp };
      }

      // ── Voice, Pet Workshop & Wearable ──
      case "voice.session.start":
        return voiceMgr.startSession(params);
      case "voice.session.stop":
        return voiceMgr.stopSession(params.voiceSessionId);
      case "voice.session.token":
        return voiceMgr.mintRealtimeEphemeralToken(params);
      case "voice.utterance":
        return voiceMgr.handleUtterance(params);
      case "voice.barge_in":
        return voiceMgr.bargeIn(params);
      case "voice.metrics":
        return voiceMgr.getMetrics(params.voiceSessionId);
      case "voice.grammar": {
        const inb = await inbox.getInbox();
        const groups = botGroup.listGroups();
        const parsed = parseFastVoiceCommand(params.transcript, {
          topAsk: inb.items.find((i) => i.group === "decide") || null,
          groups,
        });
        if (parsed.matched && parsed.safeToAutoExecute && params.execute !== false) {
          if (parsed.intent === "answer_ask" && parsed.params.id) {
            const execRes = await inbox.answerItem({
              ref: parsed.params.id,
              value: parsed.params.value,
              by: "voice",
            });
            return { ...parsed, executed: true, result: execRes };
          }
          if (parsed.intent === "add_todo") {
            return { ...parsed, executed: true, result: hud.addTodo({ text: parsed.params.text }) };
          }
          if (parsed.intent === "add_note") {
            return { ...parsed, executed: true, result: hud.addNote({ body: parsed.params.text }) };
          }
          if (parsed.intent === "query_quotas") {
            return { ...parsed, executed: true, result: await hud.listQuotas() };
          }
          if (parsed.intent === "query_sessions") {
            return { ...parsed, executed: true, result: await hud.listSessions() };
          }
        }
        return parsed;
      }

      case "pet.packs":
        return hud.listPetPacks();
      case "pet.chat.history":
        return { ok: true, messages: hud.getPetChatHistory() };
      case "pet.chat.send":
        return hud.handlePetChat({ text: params.text });
      case "pet.chat.clear":
        return hud.clearPetChatHistory();

      case "wearable.digest": {
        const inb = await inbox.getInbox();
        const top = inb.items.find((i) => i.group === "decide");
        if (!top) {
          return {
            packet: encodeWristPacket({ t: "idle", id: "0", ag: "hub", rk: 0, s: "All clear", acts: [] }),
          };
        }
        return {
          packet: encodeWristPacket({
            t: "ask",
            id: top.ref,
            ag: top.host || "agent",
            rk: top.risk?.rank ?? 0,
            s: `${top.toolName || ""} ${top.reason || ""}`.trim(),
            acts: ["ok", "no"],
          }),
        };
      }

      // ── Live AgentHub & Transports ──
      case "agent.send":
        return agentHub.sendTurn({ mcpConfigPath, ...params });
      case "agent.cancel":
        return agentHub.cancelTurn(params);
      case "agent.steer":
        return agentHub.steerTurn({ mcpConfigPath, ...params });
      case "agent.events":
        return agentHub.getEventsSince(params.sessionKey, params.sinceSeq ?? 0);
      case "agent.active":
        return { turns: agentHub.listActiveTurns() };
      case "transports.status":
        return transport.getSanitizedStatus();
      case "transports.probe":
        return transport.probe();
      case "transports.heal":
        return transport.healNow();

      // ── Compute Quotas, Usage & Intel ──
      case "compute.quotas":
        return hud.listQuotas();
      case "compute.usage":
        return hud.tokenUsage(params.period || "24h", { scope: params.scope || "all" });
      case "compute.intel":
        return hud.getIntelSnapshot({ force: Boolean(params.force) });

      // ── Todos, Notes, Devices & Settings ──
      case "todos.list":
        return hud.listTodos();
      case "todos.add": {
        const r = hud.addTodo(params);
        invalidateSnapshotCache();
        return r;
      }
      case "todos.toggle": {
        const r = hud.toggleTodo(params.id);
        invalidateSnapshotCache();
        return r;
      }
      case "todos.delete": {
        const r = hud.deleteTodo(params.id);
        invalidateSnapshotCache();
        return r;
      }
      case "todos.clear_done": {
        const r = hud.clearDoneTodos();
        invalidateSnapshotCache();
        return r;
      }
      case "notes.list":
        return hud.listNotes(params);
      case "notes.add": {
        const r = hud.addNote(params);
        invalidateSnapshotCache();
        return r;
      }
      case "notes.pin": {
        const r = hud.togglePinNote(params.id);
        invalidateSnapshotCache();
        return r;
      }
      case "notes.archive": {
        const r = hud.toggleArchiveNote(params.id);
        invalidateSnapshotCache();
        return r;
      }
      case "notes.delete": {
        const r = hud.deleteNote(params.id);
        invalidateSnapshotCache();
        return r;
      }
      case "devices.list":
        return { devices: registry.listDevices() };
      case "devices.revoke": {
        const r = registry.revokeDevice(params.deviceId);
        invalidateSnapshotCache();
        return r;
      }
      case "settings.get":
        return hud.readSettings();
      case "settings.update": {
        const r = hud.writeSettings(params);
        invalidateSnapshotCache();
        broadcastEncrypted("settings.changed", { settings: r });
        return r;
      }
      case "host.control": {
        const patch = {};
        if (typeof params.enabled === "boolean") patch.enabled = params.enabled;
        if (params.hudMode === "bar" || params.hudMode === "notch") {
          patch.hudMode = params.hudMode;
          patch.notch = params.hudMode === "notch";
        }
        if (typeof params.position === "string" && params.position.trim()) {
          patch.position = params.position.trim();
        }
        if (typeof params.edgeAutoOrient === "boolean") patch.edgeAutoOrient = params.edgeAutoOrient;
        if (typeof params.privacyMode === "boolean") patch.privacyMode = params.privacyMode;
        if (typeof params.opacity === "number") patch.opacity = params.opacity;
        if (params.pet && typeof params.pet === "object") {
          const petPatch = {};
          if (typeof params.pet.enabled === "boolean") petPatch.enabled = params.pet.enabled;
          if (typeof params.pet.skin === "string" && params.pet.skin.trim()) petPatch.skin = params.pet.skin.trim();
          if (typeof params.pet.sleep === "boolean") petPatch.sleep = params.pet.sleep;
          if (typeof params.pet.freeFlight === "boolean") petPatch.freeFlight = params.pet.freeFlight;
          if (typeof params.pet.flightMode === "string") petPatch.flightMode = params.pet.flightMode;
          if (typeof params.pet.autoBubble === "boolean") petPatch.autoBubble = params.pet.autoBubble;
          patch.pet = petPatch;
        }
        const nextSettings = hud.writeSettings(patch);
        invalidateSnapshotCache();
        broadcastEncrypted("settings.changed", { settings: nextSettings });
        return { ok: true, hostId: registry.identity.hostId, settings: nextSettings };
      }

      default:
        throw Object.assign(new Error(`Unknown RPC method: ${method}`), { code: "METHOD_NOT_FOUND" });
    }
  }

  function attachSessionTransport(sendWire, closeWire) {
    let channel = null;
    let deviceCtx = null;

    const sessionHandle = {
      sendEncrypted(obj) {
        if (!channel) return;
        sendWire(channel.sealText(obj));
      },
    };

    const onWireMessage = async (rawStr) => {
      if (!channel) {
        let hello;
        try { hello = JSON.parse(rawStr); } catch { closeWire(CLOSE_CODES.PROTOCOL_ERROR, "Bad JSON"); return; }
        if (!hello || hello.type !== "client.hello") {
          closeWire(CLOSE_CODES.PROTOCOL_ERROR, "Expected client.hello");
          return;
        }
        const { deviceId, name, platform, clientStaticPubB64, clientEphemeralPubB64, otp } = hello;
        if (!deviceId || !clientStaticPubB64 || !clientEphemeralPubB64) {
          sendWire(JSON.stringify({ type: "host.error", code: "AUTH_FAILED", error: "Missing handshake keys" }));
          closeWire(CLOSE_CODES.AUTH_FAILED, "Missing handshake keys");
          return;
        }

        if (otp) {
          const reg = registry.consumeOtpAndRegister({
            otp,
            deviceId,
            name,
            platform,
            pubKeyB64: clientStaticPubB64,
          });
          if (!reg.ok) {
            sendWire(JSON.stringify({ type: "host.error", code: reg.code, error: reg.error }));
            closeWire(CLOSE_CODES.AUTH_FAILED, reg.code);
            return;
          }
        } else {
          const ver = registry.verifyDevice(deviceId, clientStaticPubB64);
          if (!ver.ok) {
            sendWire(JSON.stringify({ type: "host.error", code: ver.code, error: ver.error }));
            closeWire(ver.code === "KEY_PIN_MISMATCH" ? CLOSE_CODES.KEY_PIN_MISMATCH : CLOSE_CODES.AUTH_FAILED, ver.code);
            return;
          }
        }

        const clientCaps = Array.isArray(hello.capabilities) ? hello.capabilities : null;
        const allowCompress = clientCaps ? clientCaps.includes("framing.zstd.v2") : true;

        const hostEph = generateX25519KeyPair();
        const keys = deriveSessionKeys({
          clientStaticPubB64,
          clientEphemeralPubB64,
          hostStaticPubB64: registry.identity.publicKeyB64,
          hostEphemeralPubB64: hostEph.publicKeyB64,
          dh1: computeDH(registry.identity.privateKeyB64, clientEphemeralPubB64),
          dh2: computeDH(registry.identity.privateKeyB64, clientStaticPubB64),
          dh3: computeDH(hostEph.privateKeyB64, clientEphemeralPubB64),
        });
        channel = new SealedChannel({ role: "host", ...keys, allowCompress });
        deviceCtx = { deviceId, platform: platform || "mobile" };
        activeSessions.add(sessionHandle);

        sendWire(JSON.stringify({
          type: "host.hello",
          hostId: registry.identity.hostId,
          hostName: registry.identity.hostName,
          hostStaticPubB64: registry.identity.publicKeyB64,
          hostEphemeralPubB64: hostEph.publicKeyB64,
          protocolVersion: PROTOCOL_VERSION,
          capabilities: CAPABILITIES,
          bootId,
          seq: seqCounter,
        }));
        return;
      }

      let req;
      try {
        req = channel.openJson(rawStr);
      } catch {
        closeWire(CLOSE_CODES.POLICY_VIOLATION, "E2EE decryption failed");
        return;
      }
      if (!req || req.type !== "rpc.req") return;
      try {
        const result = await handleRpc(req.method, req.params, deviceCtx);
        sessionHandle.sendEncrypted({ type: "rpc.res", id: req.id, ok: true, result });
      } catch (err) {
        sessionHandle.sendEncrypted({
          type: "rpc.res",
          id: req.id,
          ok: false,
          code: err?.code || "INTERNAL_ERROR",
          error: String(err?.message || err),
        });
      }
    };

    const cleanup = () => {
      activeSessions.delete(sessionHandle);
    };

    return { onWireMessage, cleanup };
  }

  function connectToRelay(url) {
    if (!url || relayStop) return;
    const ws = new WebSocket(url);
    relayWs = ws;
    const relaySessions = new Map(); // spliceId -> sessionTransport

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "host.register",
        hostId: registry.identity.hostId,
        hostPubKey: registry.identity.publicKeyB64,
      }));
    });

    ws.addEventListener("message", async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "splice.opened") {
        const sess = attachSessionTransport(
          (payload) => ws.send(JSON.stringify({ type: "splice.frame", spliceId: msg.spliceId, data: payload })),
          () => ws.send(JSON.stringify({ type: "splice.close", spliceId: msg.spliceId })),
        );
        relaySessions.set(msg.spliceId, sess);
      } else if (msg.type === "splice.frame") {
        const sess = relaySessions.get(msg.spliceId);
        if (sess) await sess.onWireMessage(msg.data);
      } else if (msg.type === "splice.closed") {
        const sess = relaySessions.get(msg.spliceId);
        if (sess) {
          sess.cleanup();
          relaySessions.delete(msg.spliceId);
        }
      }
    });

    ws.addEventListener("close", () => {
      for (const s of relaySessions.values()) s.cleanup();
      relaySessions.clear();
      if (!relayStop) {
        setTimeout(() => connectToRelay(url), 2000).unref?.();
      }
    });
    ws.addEventListener("error", () => {});
  }

  function isLoopbackAddr(addr) {
    const clean = String(addr || "");
    return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
  }

  function matchLocalBearer(req) {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
    if (!m) return false;
    const actual = Buffer.from(m[1], "utf8");
    const expected = Buffer.from(localControlToken, "utf8");
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  }

  function readSmallBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total <= 64 * 1024) chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch {
          resolve({});
        }
      });
    });
  }

  async function start() {
    directHttp = http.createServer(async (req, res) => {
      const urlPath = String(req.url || "/").split("?")[0];
      const sendJson = (status, body) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };

      if (urlPath.startsWith("/local/")) {
        if (!isLoopbackAddr(req.socket?.remoteAddress)) {
          sendJson(403, { ok: false, error: "Loopback only" });
          return;
        }
        if (!matchLocalBearer(req)) {
          sendJson(401, { ok: false, error: "Unauthorized" });
          return;
        }
        if (req.method === "GET" && urlPath === "/local/status") {
          const forceRefresh = String(req.url || "").includes("refresh=1");
          sendJson(200, {
            ok: true,
            hostId: registry.identity.hostId,
            hostName: registry.identity.hostName,
            fingerprint: registry.identity.fingerprint,
            directPort: actualDirectPort,
            transportStatus: transport.getSanitizedStatus(),
            probe: getCachedProbe(forceRefresh),
            devices: registry.listDevices(),
            activeTurns: agentHub.listActiveTurns(),
          });
          return;
        }
        if (req.method === "POST" && urlPath === "/local/pair-offer") {
          const { offer, uri } = createPairingOffer();
          sendJson(200, { ok: true, offer, uri });
          return;
        }
        if (req.method === "GET" && urlPath === "/local/devices") {
          sendJson(200, { ok: true, devices: registry.listDevices() });
          return;
        }
        if (req.method === "POST" && urlPath === "/local/devices/revoke") {
          const body = await readSmallBody(req);
          const r = registry.revokeDevice(body.deviceId);
          sendJson(200, r);
          return;
        }
        if (req.method === "POST" && urlPath === "/local/ingress/probe") {
          const r = await transport.probePublicHealth();
          sendJson(200, r);
          return;
        }
        if (req.method === "POST" && urlPath === "/local/ingress/heal") {
          const r = await transport.healNow();
          cachedProbe = transport.probe();
          cachedProbeAt = Date.now();
          sendJson(200, r);
          return;
        }
        sendJson(404, { ok: false, error: "Unknown local endpoint" });
        return;
      }

      if (urlPath === "/healthz" || urlPath === "/livez") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ ok: true, service: "magpie-hubd", ts: Date.now() }));
        return;
      }

      sendJson(200, {
        ok: true,
        service: "magpie-hubd",
        hostId: registry.identity.hostId,
        hostName: registry.identity.hostName,
        fingerprint: registry.identity.fingerprint,
      });
    });
    directWss = createMinimalWsServer(directHttp, {
      path: "/ws",
      maxPayloadBytes: MAX_FRAME_BYTES,
      onConnection(ws) {
        const sess = attachSessionTransport(
          (payload) => ws.send(payload),
          (code, reason) => ws.close(code, reason),
        );
        ws.on("message", (data) => sess.onWireMessage(typeof data === "string" ? data : data.toString("utf8")));
        ws.on("error", () => sess.cleanup());
        ws.on("close", () => sess.cleanup());
      },
    });
    await new Promise((resolve) => directHttp.listen(directPort, directHost, resolve));
    actualDirectPort = directHttp.address().port;
    transport.setLocalPort(actualDirectPort);
    await transport.start();
    if (loopbackMcp) {
      await loopbackMcp.start();
      mcpConfigPath = loopbackMcp.writeTempMcpConfig(dataDir);
    }

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      lockFilePath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        port: actualDirectPort,
        hostId: registry.identity.hostId,
        hostName: registry.identity.hostName,
        fingerprint: registry.identity.fingerprint,
        token: localControlToken,
        startedAt: Date.now(),
      }, null, 2),
      "utf8",
    );

    hud.beat();
    if (syncPcCollab) {
      try {
        const pcState = hud.getPcCollabState?.();
        if (pcState) botGroup.syncFromExternal(pcState);
      } catch { /* non-fatal */ }
    }
    // 异步预热一次传输探针缓存，确保 /local/status 首包毫秒级响应且不阻塞启动
    const warmTimer = setTimeout(() => {
      try { getCachedProbe(true); } catch {}
    }, 20);
    warmTimer.unref?.();
    heartbeatTimer = setInterval(() => {
      try { hud.beat(); } catch {}
    }, heartbeatMs);
    heartbeatTimer.unref?.();

    if (relayUrl) connectToRelay(relayUrl);
    return {
      hostId: registry.identity.hostId,
      hostName: registry.identity.hostName,
      directPort: actualDirectPort,
      directWsUrl: `ws://${directHost}:${actualDirectPort}/ws`,
      loopbackMcpUrl: loopbackMcp?.url ?? null,
      candidates: transport.getCandidates(),
      transportStatus: transport.getSanitizedStatus(),
    };
  }

  function createPairingOffer() {
    return registry.createPairingOffer({ candidates: transport.getCandidates() });
  }

  async function stop() {
    relayStop = true;
    clearInterval(heartbeatTimer);
    agentHub.dispose();
    await loopbackMcp?.stop();
    await transport.stop();
    try {
      if (existsSync(lockFilePath)) {
        const cur = JSON.parse(readFileSync(lockFilePath, "utf8"));
        if (cur?.pid === process.pid && cur?.token === localControlToken) {
          rmSync(lockFilePath, { force: true });
        }
      }
    } catch {}
    try { relayWs?.close(); } catch {}
    try { directWss?.dispose(); } catch {}
    if (directHttp) await new Promise((resolve) => directHttp.close(resolve));
    botGroup.close();
    registry.close();
  }

  return {
    registry,
    botGroup,
    inbox,
    hud,
    transport,
    loopbackMcp,
    agentHub,
    voiceMgr,
    lockFilePath,
    localControlToken,
    handleRpc,
    createPairingOffer,
    broadcastEncrypted,
    start,
    stop,
  };
}
