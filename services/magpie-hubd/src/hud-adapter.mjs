import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export function resolveHudLibDir(hudLibDir) {
  const candidates = [
    hudLibDir,
    process.env.MAGPIE_HUD_LIB_DIR,
    process.env.MAGPIE_PLUGIN_PACK_DIR
      ? join(process.env.MAGPIE_PLUGIN_PACK_DIR, "plugins", "magpie-hud", "lib")
      : null,
    join(HERE, "../../../../magpie-plugin-pack/plugins/magpie-hud/lib"),
    join(HERE, "../../../magpie-plugin-pack/plugins/magpie-hud/lib"),
  ].filter(Boolean);
  return candidates.find((d) => existsSync(join(d, "channel.mjs"))) || null;
}

export async function createHudAdapter({ hudLibDir, channelDirOverride, bundledHudModules = null } = {}) {
  let channelMod;
  let sessionsMod;
  let usageIdx;
  let providerQuotasMod;
  let tokensMod;
  let intelMod;
  let settingsMod;
  let todosMod;
  let notesMod;
  let msgMod;
  let petChatMod;
  let petPacksMod;
  let collabHubMod = null;
  let kestrelMod = null;
  let libDir = "bundled";

  if (bundledHudModules) {
    ({
      channelMod,
      sessionsMod,
      usageIdx,
      providerQuotasMod,
      tokensMod,
      intelMod,
      settingsMod,
      todosMod,
      notesMod,
      msgMod,
      petChatMod,
      petPacksMod,
      collabHubMod = null,
      kestrelMod = null,
    } = bundledHudModules);
  } else {
    libDir = resolveHudLibDir(hudLibDir);
    if (!libDir) {
      throw new Error("Cannot locate plugins/magpie-hud/lib; set MAGPIE_HUD_LIB_DIR or MAGPIE_PLUGIN_PACK_DIR");
    }

    const imp = (rel) => import(pathToFileURL(join(libDir, rel)).href);
    const impOpt = (rel) => (existsSync(join(libDir, rel)) ? imp(rel).catch(() => null) : Promise.resolve(null));
    [
      channelMod,
      sessionsMod,
      usageIdx,
      providerQuotasMod,
      tokensMod,
      intelMod,
      settingsMod,
      todosMod,
      notesMod,
      msgMod,
      petChatMod,
      petPacksMod,
      collabHubMod,
      kestrelMod,
    ] = await Promise.all([
      imp("channel.mjs"),
      imp("sessions.mjs"),
      imp("usage/index.mjs"),
      imp("usage/provider-quotas.mjs"),
      imp("usage/tokens.mjs"),
      imp("intel/index.mjs"),
      imp("settings.mjs"),
      imp("todos.mjs"),
      imp("notes.mjs"),
      imp("messaging.mjs"),
      imp("pet-chat.mjs"),
      imp("pet-packs.mjs"),
      impOpt("collab-hub.mjs"),
      impOpt("kestrel-bridge.mjs"),
    ]);
  }

  const chDir = () => channelDirOverride || channelMod.channelRoot();

  const adapter = {
    libDir,
    beat: () => channelMod.beat(chDir()),
    pendingAsks: () => channelMod.pendingAsks(chDir()),
    answerAsk: (id, value, opts) => channelMod.answerAsk(id, value, chDir(), opts),
    kestrelPendingAsks: () => kestrelMod?.fetchKestrelAsks?.() ?? Promise.resolve([]),
    answerKestrelAsk: (id, value, opts) =>
      kestrelMod?.answerKestrelAsk?.(id, value, opts) ?? Promise.resolve({ ok: false, error: "kestrel_bridge_unavailable" }),
    kestrelStatus: () =>
      kestrelMod?.getKestrelStatus?.() ?? { configured: false, online: false, url: null, sessionCount: 0, askCount: 0 },
    sendKestrelMessage: (args) =>
      kestrelMod?.sendKestrelMessage?.(args) ?? Promise.resolve({ ok: false, error: "kestrel_bridge_unavailable" }),
    channelStatus: () => channelMod.channelStatus(chDir()),
    listSessions: () => sessionsMod.listSessions(),
    listQuotas: () => usageIdx.listQuotas(),
    providerQuotas: () => providerQuotasMod.providerQuotas(),
    tokenUsage: (period, opts) => tokensMod.tokenUsage(period, opts),
    getIntelSnapshot: (opts) => intelMod.getIntelSnapshot(opts),
    readSettings: () => settingsMod.readSettings(),
    writeSettings: (s) => settingsMod.writeSettings(s),
    listTodos: () => todosMod.listTodos(),
    addTodo: (p) => todosMod.addTodo(p),
    toggleTodo: (id) => todosMod.toggleTodo(id),
    deleteTodo: (id) => todosMod.deleteTodo(id),
    clearDoneTodos: () => todosMod.clearDoneTodos(),
    listNotes: (p) => notesMod.listNotes(p),
    addNote: (p) => notesMod.addNote(p),
    togglePinNote: (id) => notesMod.togglePinNote(id),
    toggleArchiveNote: (id) => notesMod.toggleArchiveNote(id),
    deleteNote: (id) => notesMod.deleteNote(id),
    createMessaging: () => msgMod.createMessaging(),
    listPetPacks: () => petPacksMod.listPetPacks(),
    getPetChatHistory: () => petChatMod.getPetChatHistory(),
    clearPetChatHistory: () => petChatMod.clearPetChatHistory(),
    handlePetChat: ({ text, fetchImpl } = {}) =>
      petChatMod.handlePetChat({
        text,
        engine: adapter,
        settings: settingsMod.readSettings(),
        fetchImpl,
      }),
    getPcCollabState: () => {
      try {
        return collabHubMod?.getCollabState?.() ?? null;
      } catch {
        return null;
      }
    },
    mirrorBotToPc: (bot) => {
      try {
        if (!collabHubMod?.listBots || !collabHubMod?.createBot) return false;
        const existing = collabHubMod.listBots();
        if (existing.some((x) => x.id === bot.id || x.name === bot.name)) return false;
        collabHubMod.createBot({
          name: bot.name,
          engine: bot.engine,
          role: bot.role,
          modelId: bot.modelId,
          defaultWorkspace: bot.defaultWorkspace,
          systemPrompt: bot.systemPrompt,
          privateIsolated: bot.privateIsolated,
        });
        return true;
      } catch {
        return false;
      }
    },
    mirrorGroupToPc: (group) => {
      try {
        if (!collabHubMod?.getCollabState || !collabHubMod?.createGroup) return false;
        const st = collabHubMod.getCollabState();
        if (st.groups.some((x) => x.id === group.id || x.name === group.name)) return false;
        const pcBotIds = [];
        for (const m of group.members ?? []) {
          const hit = st.bots.find((b) => b.id === m.id || b.name === m.name);
          if (hit && !hit.privateIsolated) pcBotIds.push(hit.id);
        }
        collabHubMod.createGroup({
          name: group.name,
          workspacePath: group.workspacePath,
          dispatchPolicy: group.dispatchPolicy || "mentions",
          memberBotIds: pcBotIds,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
  return adapter;
}
