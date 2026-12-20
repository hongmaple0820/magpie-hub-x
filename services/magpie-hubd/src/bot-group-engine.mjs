import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { openSqlite } from "./sqlite-compat.mjs";
import { validateBotProfile, validateGroupWorkspace } from "../../../packages/protocol/src/index.mjs";
import { defaultHubDataDir } from "./device-registry.mjs";

const MAX_GROUP_MEMBERS = 12;
const STALL_LIMIT = 3;

/**
 * Parse @mentions accurately:
 * - Ignores emails (foo@bar), inline code (`@bot`), and trailing identifier chars.
 * - Matches longest bot name first, case-insensitively.
 * - Recognizes @all / @everyone / @所有人 / @全体.
 */
export function parseMentions(text, members = []) {
  const src = String(text || "");
  const stripped = src.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ");
  const allMatch = /(?:^|[\s(,，。！!？?])@(all|everyone|所有人|全体)(?=$|[\s),，。！!？?])/i.test(stripped);
  if (allMatch) {
    return { all: true, botIds: members.map((m) => m.id) };
  }
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const matchedIds = [];
  for (const bot of sorted) {
    const escaped = bot.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|(?<![a-zA-Z0-9_.]))@${escaped}(?=$|[^a-zA-Z0-9_-])`, "i");
    if (re.test(stripped) && !matchedIds.includes(bot.id)) {
      matchedIds.push(bot.id);
    }
  }
  return { all: false, botIds: matchedIds };
}

export class BotGroupEngine {
  constructor({ dbPath } = {}) {
    const resolved = dbPath || join(defaultHubDataDir(), "coordination.sqlite");
    mkdirSync(dirname(resolved), { recursive: true });
    this.db = openSqlite(resolved);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        engine TEXT NOT NULL,
        role TEXT NOT NULL,
        model_id TEXT NOT NULL,
        thinking_level TEXT NOT NULL,
        permission_preset TEXT NOT NULL,
        default_workspace TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        private_isolated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        isolation_mode TEXT NOT NULL,
        admin_bot_id TEXT,
        dispatch_policy TEXT NOT NULL,
        announcement TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_members (
        group_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (group_id, bot_id)
      );
      CREATE TABLE IF NOT EXISTS room_messages (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        sender_kind TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT,
        mentions_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_works (
        work_id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        origin_bot_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS room_waits (
        work_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        PRIMARY KEY (work_id, to_bot_id)
      );
      CREATE TABLE IF NOT EXISTS chain_progress (
        group_id TEXT PRIMARY KEY,
        last_hash TEXT,
        stall_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions_meta (
        session_id TEXT PRIMARY KEY,
        parent_session_id TEXT,
        fork_point_seq INTEGER,
        bot_id TEXT,
        group_id TEXT,
        engine TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        handoff_summary TEXT,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
  }

  // ── Bots ──
  createBot(input) {
    const v = validateBotProfile(input);
    const id = v.id || ("bot_" + randomUUID().replace(/-/g, "").slice(0, 10));
    this.db.prepare(`
      INSERT INTO bots (id, name, engine, role, model_id, thinking_level, permission_preset, default_workspace, system_prompt, private_isolated, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, v.name, v.engine, v.role, v.modelId, v.thinkingLevel, v.permissionPreset,
      v.defaultWorkspace, v.systemPrompt, v.privateIsolated ? 1 : 0, Date.now(),
    );
    return this.getBot(id);
  }

  getBot(id) {
    const row = this.db.prepare("SELECT * FROM bots WHERE id = ?").get(String(id));
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      engine: row.engine,
      role: row.role,
      modelId: row.model_id,
      thinkingLevel: row.thinking_level,
      permissionPreset: row.permission_preset,
      defaultWorkspace: row.default_workspace,
      systemPrompt: row.system_prompt,
      privateIsolated: Boolean(row.private_isolated),
      createdAt: row.created_at,
    };
  }

  listBots() {
    return this.db.prepare("SELECT id FROM bots ORDER BY created_at ASC").all().map((r) => this.getBot(r.id));
  }

  updateBot(id, patch) {
    const cur = this.getBot(id);
    if (!cur) throw new Error("Bot not found");
    const next = validateBotProfile({ ...cur, ...patch, id });
    this.db.prepare(`
      UPDATE bots SET name=?, engine=?, role=?, model_id=?, thinking_level=?, permission_preset=?, default_workspace=?, system_prompt=?, private_isolated=?
      WHERE id=?
    `).run(
      next.name, next.engine, next.role, next.modelId, next.thinkingLevel,
      next.permissionPreset, next.defaultWorkspace, next.systemPrompt, next.privateIsolated ? 1 : 0, id,
    );
    return this.getBot(id);
  }

  deleteBot(id) {
    this.db.prepare("DELETE FROM group_members WHERE bot_id = ?").run(String(id));
    const res = this.db.prepare("DELETE FROM bots WHERE id = ?").run(String(id));
    return { ok: res.changes > 0 };
  }

  // ── Groups ──
  createGroup(input) {
    const v = validateGroupWorkspace(input);
    const id = v.id || ("grp_" + randomUUID().replace(/-/g, "").slice(0, 10));
    for (const bid of v.memberBotIds) {
      const b = this.getBot(bid);
      if (!b) throw new Error(`Bot ${bid} not found`);
      if (b.privateIsolated) throw new Error(`Private Bot ${b.name} cannot join a group`);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT INTO groups (id, name, workspace_path, isolation_mode, admin_bot_id, dispatch_policy, announcement, paused, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(id, v.name, v.workspacePath, v.isolationMode, v.adminBotId, v.dispatchPolicy, v.announcement, Date.now());

      const insMember = this.db.prepare("INSERT INTO group_members (group_id, bot_id, position) VALUES (?, ?, ?)");
      v.memberBotIds.slice(0, MAX_GROUP_MEMBERS).forEach((bid, idx) => insMember.run(id, bid, idx));
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return this.getGroup(id);
  }

  getGroup(id) {
    const row = this.db.prepare("SELECT * FROM groups WHERE id = ?").get(String(id));
    if (!row) return null;
    const memberRows = this.db.prepare(
      "SELECT bot_id FROM group_members WHERE group_id = ? ORDER BY position ASC",
    ).all(row.id);
    const members = memberRows.map((m) => this.getBot(m.bot_id)).filter(Boolean);
    return {
      id: row.id,
      name: row.name,
      workspacePath: row.workspace_path,
      isolationMode: row.isolation_mode,
      adminBotId: row.admin_bot_id,
      dispatchPolicy: row.dispatch_policy,
      announcement: row.announcement,
      paused: Boolean(row.paused),
      pauseReason: row.pause_reason || null,
      memberBotIds: members.map((m) => m.id),
      members,
      createdAt: row.created_at,
    };
  }

  listGroups() {
    return this.db.prepare("SELECT id FROM groups ORDER BY created_at ASC").all().map((r) => this.getGroup(r.id));
  }

  listPausedGroups() {
    return this.db.prepare("SELECT id FROM groups WHERE paused = 1 ORDER BY created_at ASC").all().map((r) => this.getGroup(r.id));
  }

  getOrCreateDmGroup(botId) {
    const bot = this.getBot(botId);
    if (!bot) throw new Error("Bot not found");
    const dmId = `dm_${bot.id}`;
    const existing = this.getGroup(dmId);
    if (existing) return existing;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`
        INSERT INTO groups (id, name, workspace_path, isolation_mode, admin_bot_id, dispatch_policy, announcement, paused, created_at)
        VALUES (?, ?, ?, 'shared-dir', ?, 'broadcast', 'DM', 0, ?)
      `).run(dmId, bot.name, bot.defaultWorkspace || ".", bot.id, Date.now());
      this.db.prepare("INSERT OR IGNORE INTO group_members (group_id, bot_id, position) VALUES (?, ?, 0)").run(dmId, bot.id);
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return this.getGroup(dmId);
  }

  syncFromExternal({ bots = [], groups = [] } = {}) {
    let importedBots = 0;
    let importedGroups = 0;
    const existingBots = this.listBots();
    const botById = new Map(existingBots.map((b) => [b.id, b]));
    const botByName = new Map(existingBots.map((b) => [b.name.toLowerCase(), b]));
    const extIdToLocalId = new Map();

    for (const b of bots) {
      if (!b?.id || !b?.name) continue;
      const existing = botById.get(b.id) || botByName.get(String(b.name).toLowerCase());
      if (existing) {
        extIdToLocalId.set(b.id, existing.id);
        continue;
      }
      try {
        const created = this.createBot({
          id: b.id,
          name: b.name,
          engine: b.engine || "claude",
          role: b.role || "developer",
          modelId: b.modelId || "cli-default",
          thinkingLevel: b.thinkingLevel || "default",
          permissionPreset: b.permissionPreset || "default",
          defaultWorkspace: b.defaultWorkspace || "",
          systemPrompt: b.systemPrompt || "",
          privateIsolated: Boolean(b.privateIsolated),
        });
        botById.set(created.id, created);
        botByName.set(created.name.toLowerCase(), created);
        extIdToLocalId.set(b.id, created.id);
        importedBots += 1;
      } catch { /* skip incompatible entries */ }
    }

    const existingGroups = this.listGroups();
    const grpById = new Map(existingGroups.map((g) => [g.id, g]));
    const grpByName = new Map(existingGroups.map((g) => [g.name.toLowerCase(), g]));

    for (const g of groups) {
      if (!g?.id || !g?.name) continue;
      if (grpById.has(g.id) || grpByName.has(String(g.name).toLowerCase())) continue;
      try {
        const validMembers = (Array.isArray(g.memberBotIds) ? g.memberBotIds : [])
          .map((bid) => extIdToLocalId.get(bid) || bid)
          .filter((bid) => {
            const bot = this.getBot(bid);
            return Boolean(bot && (!bot.privateIsolated || g.kind === "dm"));
          });
        if (g.kind === "dm" && validMembers.length === 1) {
          const dm = this.getOrCreateDmGroup(validMembers[0]);
          grpById.set(dm.id, dm);
          grpByName.set(dm.name.toLowerCase(), dm);
          importedGroups += 1;
        } else {
          const created = this.createGroup({
            id: g.id,
            name: g.name,
            workspacePath: g.workspacePath || ".",
            isolationMode: g.isolationMode === "git-worktree" ? "per-bot-worktree" : "shared-dir",
            dispatchPolicy: g.dispatchPolicy || "mentions",
            memberBotIds: [...new Set(validMembers)],
          });
          grpById.set(created.id, created);
          grpByName.set(created.name.toLowerCase(), created);
          importedGroups += 1;
        }
      } catch { /* skip incompatible entries */ }
    }
    return { importedBots, importedGroups };
  }

  addGroupMember(groupId, botId) {
    const grp = this.getGroup(groupId);
    if (!grp) throw new Error("Group not found");
    const bot = this.getBot(botId);
    if (!bot) throw new Error("Bot not found");
    if (bot.privateIsolated) throw new Error("Private Bot cannot join a group");
    if (grp.memberBotIds.includes(botId)) return grp;
    if (grp.memberBotIds.length >= MAX_GROUP_MEMBERS) throw new Error("Group member limit (12) reached");
    this.db.prepare("INSERT INTO group_members (group_id, bot_id, position) VALUES (?, ?, ?)").run(
      groupId, botId, grp.memberBotIds.length,
    );
    return this.getGroup(groupId);
  }

  // ── 3-State Zero-Echo Room Messaging ──
  postRoomMessage({ groupId, senderKind = "user", senderId = "owner", mode = "invite", text, attachments = [] }) {
    const grp = this.getGroup(groupId);
    if (!grp) throw new Error("Group not found");
    const cleanText = String(text || "");
    const mentions = parseMentions(cleanText, grp.members);
    const msgId = "msg_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO room_messages (id, group_id, sender_kind, sender_id, mode, text, attachments_json, mentions_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      msgId, groupId, senderKind, senderId, mode, cleanText,
      JSON.stringify(attachments), JSON.stringify(mentions.botIds), now,
    );

    // STRICT ZERO-ECHO: visible messages NEVER wake any bot, even if @mentions appear in body text
    if (mode === "visible") {
      return { messageId: msgId, mode: "visible", wakeTargets: [] };
    }

    // User invite resets stall guard & clears pause
    if (senderKind === "user" && mode === "invite") {
      this.db.prepare("UPDATE groups SET paused = 0, pause_reason = NULL WHERE id = ?").run(groupId);
      this.db.prepare("INSERT OR REPLACE INTO chain_progress (group_id, last_hash, stall_count, updated_at) VALUES (?, NULL, 0, ?)")
        .run(groupId, now);
    }

    let wakeTargets = [];
    if (mentions.botIds.length > 0) {
      wakeTargets = mentions.botIds;
    } else if (grp.dispatchPolicy === "admin-first" && grp.adminBotId && grp.memberBotIds.includes(grp.adminBotId)) {
      wakeTargets = [grp.adminBotId];
    } else if (grp.memberBotIds.length > 0) {
      wakeTargets = [...grp.memberBotIds];
    }

    return { messageId: msgId, mode, wakeTargets };
  }

  listRoomMessages(groupId, limit = 100) {
    return this.db.prepare(`
      SELECT id, group_id AS groupId, sender_kind AS senderKind, sender_id AS senderId, mode, text,
             attachments_json AS attachmentsJson, mentions_json AS mentionsJson, created_at AS createdAt
      FROM room_messages WHERE group_id = ? ORDER BY created_at ASC LIMIT ?
    `).all(String(groupId), limit).map((r) => ({
      id: r.id,
      groupId: r.groupId,
      senderKind: r.senderKind,
      senderId: r.senderId,
      mode: r.mode,
      text: r.text,
      attachments: JSON.parse(r.attachmentsJson || "[]"),
      mentions: JSON.parse(r.mentionsJson || "[]"),
      createdAt: r.createdAt,
    }));
  }

  // ── Explicit Delegation + Wait-Graph Cycle Guard + 3-Step Stall Auto-Pause ──
  #wouldCreateCycle(groupId, fromBotId, toBotIds) {
    const activeEdges = this.db.prepare(
      "SELECT from_bot_id, to_bot_id FROM room_waits WHERE group_id = ? AND status = 'waiting'",
    ).all(groupId);
    const adj = new Map();
    const addEdge = (u, v) => {
      if (!adj.has(u)) adj.set(u, new Set());
      adj.get(u).add(v);
    };
    for (const e of activeEdges) addEdge(e.from_bot_id, e.to_bot_id);
    for (const t of toBotIds) {
      if (t === fromBotId) return true;
      addEdge(fromBotId, t);
    }
    // Check if fromBotId is reachable from any toBotId (cycle back to fromBotId)
    const visited = new Set();
    const stack = [...toBotIds];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === fromBotId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of adj.get(cur) ?? []) stack.push(nxt);
    }
    return false;
  }

  delegateWork({ groupId, fromBotId, toBotIds, goal, progressHash = "" }) {
    const grp = this.getGroup(groupId);
    if (!grp) return { ok: false, code: "GROUP_NOT_FOUND", error: "群组不存在" };
    if (grp.paused) return { ok: false, code: "CHAIN_STALLED_PAUSED", error: "群协作已暂停，请用户点击继续" };

    const targets = [...new Set((toBotIds || []).map(String))];
    if (!targets.length) return { ok: false, code: "NO_TARGETS", error: "缺少委派目标 Bot" };
    for (const t of targets) {
      if (!grp.memberBotIds.includes(t)) {
        return { ok: false, code: "NOT_IN_GROUP", error: `Bot ${t} 不在当前群组内` };
      }
    }
    if (this.#wouldCreateCycle(groupId, fromBotId, targets)) {
      return { ok: false, code: "WAIT_CYCLE_DETECTED", error: "检测到循环委派等待图，已拦截" };
    }

    // 3-step deterministic stall detection
    const prog = this.db.prepare("SELECT last_hash, stall_count FROM chain_progress WHERE group_id = ?").get(groupId);
    const sig = String(progressHash || "");
    let stallCount = 0;
    if (prog && prog.last_hash !== null && prog.last_hash === sig) {
      stallCount = prog.stall_count + 1;
    } else {
      stallCount = 1;
    }
    if (stallCount >= STALL_LIMIT) {
      this.db.prepare("UPDATE groups SET paused = 1, pause_reason = ? WHERE id = ?")
        .run("连续 3 步无实质推进（无文件/输出增量），自动暂停防空转", groupId);
      this.db.prepare("INSERT OR REPLACE INTO chain_progress (group_id, last_hash, stall_count, updated_at) VALUES (?, ?, ?, ?)")
        .run(groupId, sig, stallCount, Date.now());
      this.postRoomMessage({
        groupId,
        senderKind: "system",
        senderId: "guard",
        mode: "visible",
        text: "连续 3 次委派无实质进展，已自动暂停协作链以保护配额。点击「继续」恢复执行。",
      });
      return { ok: false, code: "CHAIN_STALLED_PAUSED", error: "连续无进展，已自动暂停群协作链" };
    }

    const workId = "wk_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR REPLACE INTO chain_progress (group_id, last_hash, stall_count, updated_at) VALUES (?, ?, ?, ?)")
        .run(groupId, sig, stallCount, now);
      this.db.prepare(`
        INSERT INTO room_works (work_id, group_id, origin_bot_id, goal, status, created_at)
        VALUES (?, ?, ?, ?, 'running', ?)
      `).run(workId, groupId, fromBotId, String(goal || ""), now);
      const insWait = this.db.prepare(
        "INSERT INTO room_waits (work_id, group_id, from_bot_id, to_bot_id, status) VALUES (?, ?, ?, ?, 'waiting')",
      );
      for (const t of targets) insWait.run(workId, groupId, fromBotId, t);
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }

    return { ok: true, workId, wakeTargets: targets };
  }

  settleWork({ workId, botId, summary = "" }) {
    const work = this.db.prepare("SELECT * FROM room_works WHERE work_id = ?").get(String(workId));
    if (!work) throw new Error("Work not found");
    this.db.prepare(
      "UPDATE room_waits SET status = 'done', summary = ? WHERE work_id = ? AND to_bot_id = ?",
    ).run(String(summary || ""), workId, String(botId));

    const remaining = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM room_waits WHERE work_id = ? AND status = 'waiting'",
    ).get(workId);
    if (remaining.cnt === 0) {
      this.db.prepare("UPDATE room_works SET status = 'done', settled_at = ? WHERE work_id = ?").run(Date.now(), workId);
      const results = this.db.prepare(
        "SELECT to_bot_id AS botId, summary FROM room_waits WHERE work_id = ?",
      ).all(workId);
      return { barrierComplete: true, wakeOriginBotId: work.origin_bot_id, results };
    }
    return { barrierComplete: false, remaining: remaining.cnt };
  }

  resumeGroupChain(groupId) {
    this.db.prepare("UPDATE groups SET paused = 0, pause_reason = NULL WHERE id = ?").run(String(groupId));
    this.db.prepare("INSERT OR REPLACE INTO chain_progress (group_id, last_hash, stall_count, updated_at) VALUES (?, NULL, 0, ?)")
      .run(String(groupId), Date.now());
    return this.getGroup(groupId);
  }

  // ── Session Lineage & Fork Tree ──
  registerSession({ sessionId, parentSessionId = null, forkPointSeq = null, botId = null, groupId = null, engine, title, workspacePath, handoffSummary = "" }) {
    const id = sessionId || ("sess_" + randomUUID().replace(/-/g, "").slice(0, 12));
    this.db.prepare(`
      INSERT OR REPLACE INTO sessions_meta (session_id, parent_session_id, fork_point_seq, bot_id, group_id, engine, title, workspace_path, handoff_summary, deleted_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(id, parentSessionId, forkPointSeq, botId, groupId, String(engine || "claude"), String(title || id), String(workspacePath || ""), String(handoffSummary || ""), Date.now());
    return this.getSessionMeta(id);
  }

  getSessionMeta(sessionId) {
    const r = this.db.prepare("SELECT * FROM sessions_meta WHERE session_id = ? AND deleted_at IS NULL").get(String(sessionId));
    if (!r) return null;
    return {
      sessionId: r.session_id,
      parentSessionId: r.parent_session_id,
      forkPointSeq: r.fork_point_seq,
      botId: r.bot_id,
      groupId: r.group_id,
      engine: r.engine,
      title: r.title,
      workspacePath: r.workspace_path,
      handoffSummary: r.handoff_summary,
      createdAt: r.created_at,
    };
  }

  forkSession({ parentSessionId, forkPointSeq = 0, title, workspacePath, handoffSummary = "" }) {
    const parent = this.getSessionMeta(parentSessionId);
    if (!parent) throw new Error("Parent session not found");
    const newId = "sess_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const nativeForkSupported = ["claude", "codex", "gemini"].includes(parent.engine);
    const summary = nativeForkSupported
      ? ""
      : (handoffSummary || `Forked from ${parent.title} (${parent.sessionId}) at turn #${forkPointSeq}`);
    const created = this.registerSession({
      sessionId: newId,
      parentSessionId,
      forkPointSeq,
      botId: parent.botId,
      groupId: parent.groupId,
      engine: parent.engine,
      title: title || `${parent.title} (fork)`,
      workspacePath: workspacePath || parent.workspacePath,
      handoffSummary: summary,
    });
    return { ...created, forkMode: nativeForkSupported ? "native" : "context-pack" };
  }

  deleteSessionRecord(sessionId) {
    const res = this.db.prepare("UPDATE sessions_meta SET deleted_at = ? WHERE session_id = ? AND deleted_at IS NULL")
      .run(Date.now(), String(sessionId));
    return { ok: res.changes > 0 };
  }

  getSessionTree() {
    return this.db.prepare(
      "SELECT session_id AS sessionId, parent_session_id AS parentSessionId, fork_point_seq AS forkPointSeq, engine, title, workspace_path AS workspacePath, created_at AS createdAt FROM sessions_meta WHERE deleted_at IS NULL ORDER BY created_at ASC",
    ).all();
  }

  close() {
    this.db.close();
  }
}
