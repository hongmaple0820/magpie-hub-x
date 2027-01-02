// 鹊枢守护进程 (magpie-hubd) Bun 单文件编译专用入口：
// 静态打包 magpie-hud 全部核心引擎，产出零 Node 依赖、可在任意 PC 脱离源码仓库独立运行的 magpie-hubd.exe。
import * as channelMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/channel.mjs";
import * as sessionsMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/sessions.mjs";
import * as usageIdx from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/usage/index.mjs";
import * as providerQuotasMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/usage/provider-quotas.mjs";
import * as tokensMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/usage/tokens.mjs";
import * as intelMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/intel/index.mjs";
import * as settingsMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/settings.mjs";
import * as todosMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/todos.mjs";
import * as notesMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/notes.mjs";
import * as msgMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/messaging.mjs";
import * as petChatMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/pet-chat.mjs";
import * as petPacksMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/pet-packs.mjs";
import * as collabHubMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/collab-hub.mjs";
import * as kestrelMod from "../../../../magpie-plugin-pack/plugins/magpie-hud/lib/kestrel-bridge.mjs";

import { createHubServer } from "./hub-server.mjs";
import { createTransportManager } from "./transport-manager.mjs";

const bundledHudModules = {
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
};

const cmd = process.argv[2] || "start";
const directHost = process.env.MAGPIE_HUBD_HOST || "0.0.0.0";
const directPort = Number(process.env.MAGPIE_HUBD_PORT || 4310);
const relayUrl = process.env.MAGPIE_HUBD_RELAY || null;
const autoTunnel = process.env.MAGPIE_HUBD_AUTO_TUNNEL !== "0";
const transportOptions = {
  autoTunnel,
  autoHeal: process.env.MAGPIE_HUBD_AUTO_HEAL !== "0",
  publicTunnelUrl: process.env.MAGPIE_HUBD_TUNNEL_URL || null,
  tailscaleServe: process.env.MAGPIE_HUBD_TAILSCALE_SERVE === "1" || autoTunnel,
  tailscaleServePort: Number(process.env.MAGPIE_HUBD_TAILSCALE_PORT || 4310),
  cloudflaredQuick: process.env.MAGPIE_HUBD_CF_QUICK === "1" || autoTunnel,
  cloudflaredProtocol: process.env.MAGPIE_HUBD_CF_PROTOCOL || "auto",
};

if (cmd === "probe") {
  const tm = createTransportManager({ localPort: directPort, relayUrl, ...transportOptions });
  const report = tm.probe();
  console.log(JSON.stringify({ ok: true, ...report }, null, 2));
  process.exit(0);
}

const hub = await createHubServer({
  directHost,
  directPort,
  relayUrl,
  transportOptions,
  bundledHudModules,
});
const info = await hub.start();

if (cmd === "pair") {
  const { offer, uri } = hub.createPairingOffer();
  console.log(JSON.stringify({ ok: true, offer, uri, transportStatus: info.transportStatus }, null, 2));
  await hub.stop();
  process.exit(0);
}

console.log(`[magpie-hubd] hostId=${info.hostId} (${info.hostName})`);
console.log(`[magpie-hubd] direct WS: ${info.directWsUrl}`);
if (info.loopbackMcpUrl) console.log(`[magpie-hubd] loopback MCP: ${info.loopbackMcpUrl}`);
console.log(`[magpie-hubd] candidates: ${info.candidates.join(", ")}`);

const { offer, uri } = hub.createPairingOffer();
console.log(`[magpie-hubd] pairing OTP=${offer.otp} (fingerprint=${offer.fingerprint})`);
console.log(`[magpie-hubd] pairing URI: ${uri}`);

const shutdown = async () => {
  await hub.stop();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
