import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PureSealedChannel,
  bytesToBase64Url,
  decodePairingUri,
  pureComputeDH,
  pureDeriveSessionKeys,
  pureX25519PublicFromPrivate,
} from "../../../packages/protocol/src/index.mjs";
import { randomBytes } from "node:crypto";
import { createHubServer } from "../src/hub-server.mjs";
import { resolveHudLibDir } from "../src/hud-adapter.mjs";

const HUD_LIB = resolveHudLibDir();

test("compute.quotas, compute.usage (all/gateway), and compute.intel serve real telemetry over E2EE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-compute-"));
  const home = join(dir, "home");
  const chDir = join(dir, "channel");
  const hubDir = join(dir, "hubd");
  const magpieCfg = join(home, ".config", "magpie");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(magpieCfg, { recursive: true });
  mkdirSync(chDir, { recursive: true });

  // Seed isolated Magpie usage ledger & quotas so test runs fast and deterministically
  const nowIso = new Date().toISOString();
  writeFileSync(
    join(magpieCfg, "quotas.json"),
    JSON.stringify({
      "codex/work": {
        at: nowIso,
        quota: {
          provider: "codex",
          name: "Codex Test",
          plan: "pro",
          user: "test@example.com",
          readAt: nowIso,
          windows: [{ name: "5h", used: 30, limit: 100, display: "70% left" }],
        },
      },
    }),
  );
  writeFileSync(
    join(magpieCfg, "usage.jsonl"),
    JSON.stringify({
      t: nowIso,
      agent: "claude",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      in: 1200,
      out: 350,
      cache_read: 400,
      ttft_ms: 420,
      status: 200,
    }) + "\n",
  );

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevChan = process.env.MAGPIE_HUD_CHANNEL;
  const prevOffline = process.env.MAGPIE_HUD_OFFLINE;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_CHANNEL = chDir;
  process.env.MAGPIE_HUD_OFFLINE = "1";

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    enableLoopbackMcp: false,
  });
  const startInfo = await hub.start();

  try {
    const { uri } = hub.createPairingOffer();
    const offer = decodePairingUri(uri);
    const cStaticPriv = new Uint8Array(randomBytes(32));
    const cEphPriv = new Uint8Array(randomBytes(32));
    const cStaticPub = bytesToBase64Url(pureX25519PublicFromPrivate(cStaticPriv));
    const cEphPub = bytesToBase64Url(pureX25519PublicFromPrivate(cEphPriv));

    const ws = new WebSocket(startInfo.directWsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", (e) => reject(e.error || new Error("WS error")), { once: true });
    });

    const hostHello = await new Promise((resolve) => {
      ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true });
      ws.send(JSON.stringify({
        type: "client.hello",
        deviceId: "compute-test-dev",
        platform: "mp-weixin",
        capabilities: ["e2ee.x25519-chacha20.v1"],
        clientStaticPubB64: cStaticPub,
        clientEphemeralPubB64: cEphPub,
        otp: offer.otp,
      }));
    });

    const keys = pureDeriveSessionKeys({
      clientStaticPubB64: cStaticPub,
      clientEphemeralPubB64: cEphPub,
      hostStaticPubB64: offer.pubKey,
      hostEphemeralPubB64: hostHello.hostEphemeralPubB64,
      dh1: pureComputeDH(bytesToBase64Url(cEphPriv), offer.pubKey),
      dh2: pureComputeDH(bytesToBase64Url(cStaticPriv), offer.pubKey),
      dh3: pureComputeDH(bytesToBase64Url(cEphPriv), hostHello.hostEphemeralPubB64),
    });
    const chan = new PureSealedChannel({ role: "client", ...keys });
    const pending = new Map();
    let seq = 0;
    ws.addEventListener("message", (ev) => {
      const msg = chan.openJson(ev.data);
      if (msg.type === "rpc.res" && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error));
      }
    });
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(chan.sealText({ type: "rpc.req", id, method, params }));
    });

    const quotas = await rpc("compute.quotas");
    assert.ok(Array.isArray(quotas.clients));
    assert.ok(Array.isArray(quotas.providers));
    assert.equal(quotas.providers.length, 1);
    assert.equal(quotas.providers[0].provider, "codex");

    const usageGw = await rpc("compute.usage", { period: "7d", scope: "gateway" });
    assert.equal(usageGw.period, "7d");
    assert.equal(usageGw.scope, "gateway");
    assert.ok(usageGw.totals.total >= 1550);

    const intel = await rpc("compute.intel", { force: false });
    assert.equal(intel.offline, true);
    assert.ok(Array.isArray(intel.providersHealth));

    ws.close();
  } finally {
    await hub.stop();
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME;
    else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevChan === undefined) delete process.env.MAGPIE_HUD_CHANNEL;
    else process.env.MAGPIE_HUD_CHANNEL = prevChan;
    if (prevOffline === undefined) delete process.env.MAGPIE_HUD_OFFLINE;
    else process.env.MAGPIE_HUD_OFFLINE = prevOffline;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
