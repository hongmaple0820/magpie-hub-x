import { createHubServer } from "./hub-server.mjs";
import { createTransportManager } from "./transport-manager.mjs";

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
  syncPcCollab: process.env.MAGPIE_HUBD_SYNC_PC_COLLAB !== "0",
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
