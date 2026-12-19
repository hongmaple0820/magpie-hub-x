import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_HUD_LIB = "e:/project/maple/magpie-plugin-pack/plugins/magpie-hud/lib";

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
    } = bundledHudModules);
  } else {
    const candidates = [
      hudLibDir,
      process.env.MAGPIE_HUD_LIB_DIR,
      DEFAULT_HUD_LIB,
      join(HERE, "../../../../magpie-plugin-pack/plugins/magpie-hud/lib"),
    ].filter(Boolean);

    libDir = candidates.find((d) => existsSync(join(d, "channel.mjs")));
    if (!libDir) {
      throw new Error("Cannot locate plugins/magpie-hud/lib; set MAGPIE_HUD_LIB_DIR");
    }

    const imp = (rel) => import(pathToFileURL(join(libDir, rel)).href);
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
    ]);
  }

  const chDir = () => channelDirOverride || channelMod.channelRoot();

  const adapter = {
    libDir,
    beat: () => channelMod.beat(chDir()),
    pendingAsks: () => channelMod.pendingAsks(chDir()),
    answerAsk: (id, value, opts) => channelMod.answerAsk(id, value, chDir(), opts),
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
  };
  return adapter;
}
