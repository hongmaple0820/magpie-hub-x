import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { createHubServer } from "../src/hub-server.mjs";
import { resolveHudLibDir } from "../src/hud-adapter.mjs";

const HUD_LIB = resolveHudLibDir();

async function connectE2eeDirect(directWsUrl, pairingUri, deviceId = "ctrl-mobile-1") {
  const offer = decodePairingUri(pairingUri);
  const cStaticPriv = new Uint8Array(randomBytes(32));
  const cEphPriv = new Uint8Array(randomBytes(32));
  const cStaticPub = bytesToBase64Url(pureX25519PublicFromPrivate(cStaticPriv));
  const cEphPub = bytesToBase64Url(pureX25519PublicFromPrivate(cEphPriv));

  const ws = new WebSocket(directWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (e) => reject(e.error || new Error("WS error")), { once: true });
  });

  const hostHello = await new Promise((resolve) => {
    ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true });
    ws.send(JSON.stringify({
      type: "client.hello",
      deviceId,
      platform: "uniappx",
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
  const events = [];
  let seq = 0;

  ws.addEventListener("message", (ev) => {
    const msg = chan.openJson(ev.data);
    if (msg.type === "rpc.res" && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    } else if (msg.type === "event") {
      events.push(msg);
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(chan.sealText({ type: "rpc.req", id, method, params }));
  });

  return { ws, rpc, events, close: () => ws.close() };
}

test("groups.dm creates idempotent private DM rooms and supports room messaging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-dm-"));
  const home = join(dir, "home");
  const chDir = join(dir, "ch");
  const hubDir = join(dir, "hubd");
  mkdirSync(home, { recursive: true });
  mkdirSync(chDir, { recursive: true });

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevOff = process.env.MAGPIE_HUD_OFFLINE;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_OFFLINE = "1";

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    enableLoopbackMcp: false,
  });
  await hub.start();

  try {
    const { bot } = await hub.handleRpc("bots.create", {
      name: "PrivateClaude",
      engine: "claude",
      defaultWorkspace: dir,
      privateIsolated: true,
    });

    // Private bots cannot join multi-bot groups, but CAN open a 1-on-1 DM room via groups.dm
    const dm1 = await hub.handleRpc("groups.dm", { botId: bot.id });
    assert.equal(dm1.group.id, `dm_${bot.id}`);
    assert.equal(dm1.group.name, "PrivateClaude");
    assert.equal(dm1.group.dispatchPolicy, "broadcast");
    assert.deepEqual(dm1.group.memberBotIds, [bot.id]);

    // Calling groups.dm again is strictly idempotent
    const dm2 = await hub.handleRpc("groups.dm", { botId: bot.id });
    assert.equal(dm2.group.id, dm1.group.id);
    const allGroups = await hub.handleRpc("groups.list");
    assert.equal(allGroups.groups.filter((g) => g.id === dm1.group.id).length, 1);

    // Posting into DM room wakes the DM bot cleanly
    const post = await hub.handleRpc("groups.post", {
      groupId: dm1.group.id,
      senderKind: "user",
      senderId: "owner",
      mode: "invite",
      text: "检查当前分支状态",
    });
    assert.deepEqual(post.wakeTargets, [bot.id]);
    const msgs = await hub.handleRpc("groups.messages", { groupId: dm1.group.id });
    assert.equal(msgs.messages.length, 1);
    assert.equal(msgs.messages[0].text, "检查当前分支状态");

    // Unknown botId must reject
    await assert.rejects(() => hub.handleRpc("groups.dm", { botId: "bot_missing" }), /Bot not found/);
  } finally {
    await hub.stop();
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME;
    else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevOff === undefined) delete process.env.MAGPIE_HUD_OFFLINE;
    else process.env.MAGPIE_HUD_OFFLINE = prevOff;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collab.sync_pc bidsyncs Bots & Groups with PC collab-hub idempotently while skipping dm_* rooms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-syncpc-"));
  const home = join(dir, "home");
  const chDir = join(dir, "ch");
  const hubDir = join(dir, "hubd");
  const pcStoreDir = join(home, ".magpie-agents", "collab");
  const pcStoreFile = join(pcStoreDir, "store.json");
  mkdirSync(pcStoreDir, { recursive: true });
  mkdirSync(chDir, { recursive: true });

  // Pre-seed PC collab-hub store.json with a PC Bot & PC Group
  const now = Date.now();
  writeFileSync(
    pcStoreFile,
    JSON.stringify({
      version: 1,
      bots: [
        {
          id: "bot_pc_arch",
          name: "PcArch",
          engine: "claude",
          role: "architect",
          modelId: "cli-default",
          thinkingLevel: "default",
          permissionPreset: "default",
          defaultWorkspace: dir,
          systemPrompt: "",
          privateIsolated: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
      groups: [
        {
          id: "grp_pc_core",
          name: "PcCoreGroup",
          kind: "group",
          workspacePath: dir,
          isolationMode: "shared",
          dispatchPolicy: "mentions",
          memberBotIds: ["bot_pc_arch"],
          createdAt: now,
          updatedAt: now,
        },
      ],
      messagesByGroup: {},
      managedSessions: [],
      hiddenSessionIds: [],
      remoteHosts: [],
    }),
    "utf8",
  );

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevOff = process.env.MAGPIE_HUD_OFFLINE;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_OFFLINE = "1";

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    enableLoopbackMcp: false,
    syncPcCollab: false, // keep explicit sync test deterministic
  });
  await hub.start();

  try {
    // Create mobile-side Bot, Group, and DM room before syncing
    const { bot: mBot } = await hub.handleRpc("bots.create", {
      name: "MobileCodex",
      engine: "codex",
      defaultWorkspace: dir,
    });
    const { group: mGrp } = await hub.handleRpc("groups.create", {
      name: "MobileSquad",
      workspacePath: dir,
      memberBotIds: [mBot.id],
    });
    await hub.handleRpc("groups.dm", { botId: mBot.id });

    // First bidirectional sync pulls PC entities into SQLite & pushes mobile entities into PC store.json
    const s1 = await hub.handleRpc("collab.sync_pc");
    assert.equal(s1.ok, true);
    assert.equal(s1.importedBots, 1);
    assert.equal(s1.importedGroups, 1);
    assert.equal(s1.pushedBots, 1);
    assert.equal(s1.pushedGroups, 1);

    assert.ok(s1.bots.some((b) => b.name === "PcArch"));
    assert.ok(s1.bots.some((b) => b.name === "MobileCodex"));
    assert.ok(s1.groups.some((g) => g.name === "PcCoreGroup"));
    assert.ok(s1.groups.some((g) => g.name === "MobileSquad"));

    const pcAfter = JSON.parse(readFileSync(pcStoreFile, "utf8"));
    assert.ok(pcAfter.bots.some((b) => b.name === "MobileCodex"), "PC store should receive MobileCodex");
    assert.ok(pcAfter.groups.some((g) => g.name === "MobileSquad"), "PC store should receive MobileSquad");
    assert.equal(
      pcAfter.groups.some((g) => String(g.id).startsWith("dm_") || g.name === mBot.name),
      false,
      "DM rooms must not be mirrored as public PC groups",
    );

    // Second sync is strictly idempotent (zero duplicates)
    const s2 = await hub.handleRpc("collab.sync_pc");
    assert.equal(s2.ok, true);
    assert.equal(s2.importedBots, 0);
    assert.equal(s2.importedGroups, 0);
    assert.equal(s2.pushedBots, 0);
    assert.equal(s2.pushedGroups, 0);
    assert.ok(mGrp.id);
  } finally {
    await hub.stop();
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME;
    else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevOff === undefined) delete process.env.MAGPIE_HUD_OFFLINE;
    else process.env.MAGPIE_HUD_OFFLINE = prevOff;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host.control updates PC HUD & Pet settings over E2EE, broadcasts settings.changed & invalidates snapshot cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-ctrl-"));
  const home = join(dir, "home");
  const chDir = join(dir, "ch");
  const hubDir = join(dir, "hubd");
  mkdirSync(home, { recursive: true });
  mkdirSync(chDir, { recursive: true });

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevSettings = process.env.MAGPIE_HUD_SETTINGS;
  const prevOff = process.env.MAGPIE_HUD_OFFLINE;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_SETTINGS = join(dir, "hud-settings.json");
  process.env.MAGPIE_HUD_OFFLINE = "1";

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    enableLoopbackMcp: false,
  });
  const startInfo = await hub.start();
  const { uri } = hub.createPairingOffer();
  const mobile = await connectE2eeDirect(startInfo.directWsUrl, uri);

  try {
    // Prime hud.snapshot cache
    const snapBefore = await mobile.rpc("hud.snapshot", { period: "24h", scope: "all" });
    assert.equal(snapBefore.settings.position, "top-center");

    // 1. Switch PC HUD to slim 44px left-vertical bar + disable & sleep PC Pet + enable privacy
    const ctrl1 = await mobile.rpc("host.control", {
      hudMode: "bar",
      position: "left",
      edgeAutoOrient: true,
      privacyMode: true,
      opacity: 0.85,
      pet: {
        enabled: false,
        skin: "cyber",
        sleep: true,
        flightMode: "off",
      },
    });
    assert.equal(ctrl1.ok, true);
    assert.equal(ctrl1.hostId, startInfo.hostId);
    assert.equal(ctrl1.settings.hudMode, "bar");
    assert.equal(ctrl1.settings.notch, false);
    assert.equal(ctrl1.settings.position, "left");
    assert.equal(ctrl1.settings.privacyMode, true);
    assert.equal(ctrl1.settings.opacity, 0.85);
    assert.equal(ctrl1.settings.pet.enabled, false);
    assert.equal(ctrl1.settings.pet.skin, "cyber");
    assert.equal(ctrl1.settings.pet.sleep, true);
    assert.equal(ctrl1.settings.pet.flightMode, "off");

    // Verify encrypted settings.changed event reached mobile client
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      mobile.events.some((e) => e.event === "settings.changed" && e.data?.settings?.position === "left"),
      "settings.changed event should be broadcast over E2EE",
    );

    // Verify hud.snapshot cache was invalidated and immediately returns updated settings
    const snapAfter = await mobile.rpc("hud.snapshot", { period: "24h", scope: "all" });
    assert.equal(snapAfter.settings.position, "left");
    assert.equal(snapAfter.settings.pet.skin, "cyber");
    assert.equal(snapAfter.settings.pet.enabled, false);

    // 2. Switch PC HUD to notch mode and re-enable PC Pet
    const ctrl2 = await mobile.rpc("host.control", {
      hudMode: "notch",
      position: "top-center",
      pet: { enabled: true, sleep: false },
    });
    assert.equal(ctrl2.ok, true);
    assert.equal(ctrl2.settings.hudMode, "notch");
    assert.equal(ctrl2.settings.notch, true);
    assert.equal(ctrl2.settings.position, "top-center");
    assert.equal(ctrl2.settings.pet.enabled, true);
    assert.equal(ctrl2.settings.pet.sleep, false);

    // Verify persisted on disk
    const persisted = hub.hud.readSettings();
    assert.equal(persisted.hudMode, "notch");
    assert.equal(persisted.pet.enabled, true);
  } finally {
    mobile.close();
    await hub.stop();
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME;
    else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevSettings === undefined) delete process.env.MAGPIE_HUD_SETTINGS;
    else process.env.MAGPIE_HUD_SETTINGS = prevSettings;
    if (prevOff === undefined) delete process.env.MAGPIE_HUD_OFFLINE;
    else process.env.MAGPIE_HUD_OFFLINE = prevOff;
    rmSync(dir, { recursive: true, force: true });
  }
});
