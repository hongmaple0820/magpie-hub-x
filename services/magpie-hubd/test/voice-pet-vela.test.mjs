import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { extractSpeakableChunks, speakableText } from "../src/voice-session.mjs";
import {
  buildReplyPayload,
  parseWristPacket,
  vibrationPatternForRisk,
} from "../../../apps/wearable-vela/common/wrist-protocol.js";
import { resolveHudLibDir } from "../src/hud-adapter.mjs";

const HUD_LIB = resolveHudLibDir();

test("speakableText strips code blocks & tables and extractSpeakableChunks emits sentence chunks", () => {
  const cleaned = speakableText("请看结果：\n```js\nconst secret = 1;\n```\n| a | b |\n| - | - |\n详情见 https://example.com/a");
  assert.ok(cleaned.includes("（代码块已略过）"));
  assert.ok(!cleaned.includes("const secret"));
  assert.ok(!cleaned.includes("https://example.com"));

  const r1 = extractSpeakableChunks("第一句话已经超过八个字了！还有半句", { flush: false, minChars: 8 });
  assert.deepEqual(r1.chunks, ["第一句话已经超过八个字了！"]);
  assert.equal(r1.remainder, "还有半句");

  const r2 = extractSpeakableChunks(r1.remainder, { flush: true, minChars: 8 });
  assert.deepEqual(r2.chunks, ["还有半句"]);
});

test("Xiaomi Vela wrist protocol enforces <=256B and hard-blocks high-risk approval on wrist", () => {
  const low = parseWristPacket(JSON.stringify({ t: "ask", id: "a1", ag: "claude", rk: 0, s: "read file", acts: ["ok", "no"] }));
  assert.equal(low.allowOnWrist, true);

  const high = parseWristPacket(JSON.stringify({ t: "ask", id: "a2", ag: "claude", rk: 3, s: "rm -rf /", acts: ["ok", "no"] }));
  assert.equal(high.allowOnWrist, false);
  assert.deepEqual(high.acts, ["no"]);
  assert.equal(vibrationPatternForRisk(3).repeat, 3);

  assert.throws(() => buildReplyPayload({ id: "a2", action: "ok", rk: 2 }), /WRIST_HIGH_RISK_BLOCKED/);
  assert.equal(buildReplyPayload({ id: "a2", action: "no", rk: 2 }).value, "rejected");

  const huge = JSON.stringify({ t: "ask", id: "a", ag: "b", rk: 0, s: "x".repeat(300), acts: [] });
  assert.throws(() => parseWristPacket(huge), /256-byte limit/);
});

test("Voice Hub (L0/L2/barge-in/token), Pet Workshop, Todos/Notes & hubd.lock /local bridge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-wave4-"));
  const home = join(dir, "home");
  const chDir = join(dir, "channel");
  const hubDir = join(dir, "hubd");
  const packsDir = join(home, ".magpie-agents", "pet-packs", "test-bird");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(chDir, { recursive: true });

  writeFileSync(
    join(packsDir, "pack.json"),
    JSON.stringify({
      id: "test-bird",
      name: "青羽小鹊",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="#5ea2ff"/></svg>',
    }),
  );

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevChan = process.env.MAGPIE_HUD_CHANNEL;
  const prevPacks = process.env.MAGPIE_HUD_PET_PACKS;
  const prevChat = process.env.MAGPIE_HUD_PET_CHAT;
  const prevTodos = process.env.MAGPIE_HUD_TODOS;
  const prevNotes = process.env.MAGPIE_HUD_NOTES;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_CHANNEL = chDir;
  process.env.MAGPIE_HUD_PET_PACKS = join(home, ".magpie-agents", "pet-packs");
  process.env.MAGPIE_HUD_PET_CHAT = join(dir, "pet-chat.json");
  process.env.MAGPIE_HUD_TODOS = join(dir, "todos.json");
  process.env.MAGPIE_HUD_NOTES = join(dir, "notes.json");

  const fakeAgentRunner = ({ turnReq }) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (sig) => child.emit("exit", null, sig || "SIGTERM");
    if (turnReq.prompt.includes("HOLD_SPEECH")) {
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: "content_block_delta", delta: { text: "正在持续播报一段很长的解释内容。" } }) + "\n");
      }, 15);
    } else {
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: "content_block_delta", delta: { text: "代码检查已经全部通过了。" } }) + "\n");
        child.stdout.end();
        child.emit("exit", 0, null);
      }, 15);
    }
    return child;
  };

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    enableLoopbackMcp: false,
    agentSpawnRunner: fakeAgentRunner,
  });
  const startInfo = await hub.start();

  try {
    // Verify hubd.lock & authenticated /local/* HTTP bridge
    assert.equal(existsSync(hub.lockFilePath), true);
    const lock = JSON.parse(readFileSync(hub.lockFilePath, "utf8"));
    assert.equal(lock.port, startInfo.directPort);

    const localBase = `http://127.0.0.1:${startInfo.directPort}`;
    const unauth = await fetch(`${localBase}/local/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`${localBase}/local/status`, {
      headers: { Authorization: `Bearer ${lock.token}` },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.hostId, startInfo.hostId);

    const pairHttpRes = await fetch(`${localBase}/local/pair-offer`, {
      method: "POST",
      headers: { Authorization: `Bearer ${lock.token}` },
    });
    const pairHttpJson = await pairHttpRes.json();
    assert.equal(pairHttpJson.ok, true);
    assert.ok(pairHttpJson.uri.startsWith("magpie://pair?"));

    // Connect E2EE mobile client
    const offer = decodePairingUri(pairHttpJson.uri);
    const cStaticPriv = new Uint8Array(randomBytes(32));
    const cEphPriv = new Uint8Array(randomBytes(32));
    const cStaticPub = bytesToBase64Url(pureX25519PublicFromPrivate(cStaticPriv));
    const cEphPub = bytesToBase64Url(pureX25519PublicFromPrivate(cEphPriv));

    const ws = new WebSocket(startInfo.directWsUrl);
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    const hostHello = await new Promise((resolve) => {
      ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true });
      ws.send(JSON.stringify({
        type: "client.hello",
        deviceId: "wave4-mobile",
        platform: "android",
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

    // 1. Voice session start + L0 fast grammar execution
    const vs = await rpc("voice.session.start", { mode: "l2-cascaded" });
    const l0Res = await rpc("voice.utterance", {
      voiceSessionId: vs.voiceSessionId,
      transcript: "记待办 检查手环围栏",
    });
    assert.equal(l0Res.track, "l0-grammar");
    assert.equal(l0Res.intent, "add_todo");

    // 2. Missing realtime API key degrades cleanly without throwing
    const tokFallback = await rpc("voice.session.token", { provider: "openai" });
    assert.equal(tokFallback.ok, false);
    assert.equal(tokFallback.code, "MISSING_API_KEY");
    assert.equal(tokFallback.fallbackMode, "l2-cascaded");

    // 3. L2 cascaded turn + barge-in epoch bump & TTS flush
    const l2Start = await rpc("voice.utterance", {
      voiceSessionId: vs.voiceSessionId,
      transcript: "HOLD_SPEECH 请详细介绍",
    });
    assert.equal(l2Start.track, "l2-cascaded");
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(events.some((e) => e.event === "voice.tts.chunk" && e.data?.epoch === 1));

    const barge = await rpc("voice.barge_in", { voiceSessionId: vs.voiceSessionId });
    assert.equal(barge.ok, true);
    assert.equal(barge.epoch, 2);
    assert.ok(events.some((e) => e.event === "voice.tts.flush" && e.data?.epoch === 2));

    // 4. Pet Workshop: custom Pack v1 + Pet Chat + Todos/Notes
    const packs = await rpc("pet.packs");
    assert.ok(packs.packs.some((p) => p.id === "test-bird"));

    const chatRes = await rpc("pet.chat.send", { text: "飞一下" });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.action, "fly");

    const todosAfter = await rpc("todos.list");
    assert.ok(todosAfter.items.some((t) => t.text === "检查手环围栏"));
    await rpc("todos.delete", { id: todosAfter.items[0].id });

    // 5. Local device revocation via /local/devices/revoke
    const revRes = await fetch(`${localBase}/local/devices/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${lock.token}`,
      },
      body: JSON.stringify({ deviceId: "wave4-mobile" }),
    });
    const revJson = await revRes.json();
    assert.equal(revJson.ok, true);

    ws.close();
  } finally {
    await hub.stop();
    assert.equal(existsSync(hub.lockFilePath), false);
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore("MAGPIE_AGENTS_HOME", prevHome);
    restore("MAGPIE_HUD_CHANNEL", prevChan);
    restore("MAGPIE_HUD_PET_PACKS", prevPacks);
    restore("MAGPIE_HUD_PET_CHAT", prevChat);
    restore("MAGPIE_HUD_TODOS", prevTodos);
    restore("MAGPIE_HUD_NOTES", prevNotes);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
