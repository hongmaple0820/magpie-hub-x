import { createRelayServer } from "./relay.mjs";

const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 8787);
const maxSockets = Number(process.env.RELAY_MAX_SOCKETS || 1024);

const relay = createRelayServer({ host, port, maxSockets });
const info = await relay.start();
console.log(`[magpie-relay] listening on ${info.wsUrl} (health: http://${info.host}:${info.port}/healthz)`);

const shutdown = async () => {
  await relay.stop();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
