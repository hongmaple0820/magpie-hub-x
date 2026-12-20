import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRelayServer } from "../../../packages/relay-server/src/relay.mjs";
import {
  SealedChannel,
  computeDH,
  decodePairingUri,
  decodeWristPacket,
  deriveSessionKeys,
  generateX25519KeyPair,
} from "../../../packages/protocol/src/index.mjs";
import { createHubServer } from "../src/hub-server.mjs";
import { resolveHudLibDir } from "../src/hud-adapter.mjs";

const HUD_LIB = resolveHudLibDir();

/**
 * Helper E2EE Mobile Client connecting through the blind relay (or direct WS).
 */
async function connectMobileViaRelay({ relayWsUrl, pairingUri, deviceId, clientStatic, overrideOtp }) {
  const offer = decodePairingUri(pairingUri);
  const ws = new WebSocket(relayWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", (e) => reject(e.error || new Error("WS error")), { once: true });
  });

  const nextMsg = () => new Promise((resolve) => {
    ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true });
  });

  const pConn = nextMsg();
  ws.send(JSON.stringify({ type: "client.connect", hostId: offer.hostId, clientId: deviceId }));
  const conn = await pConn;
  assert.equal(conn.hostPubKey, offer.pubKey);

  const clientEph = generateX25519KeyPair();
  const pHello = nextMsg();
  ws.send(JSON.stringify({
    type: "splice.frame",
    spliceId: conn.spliceId,
    data: JSON.stringify({
      type: "client.hello",
      deviceId,
      name: "iPhone-17-Pro",
      platform: "ios",
      clientStaticPubB64: clientStatic.publicKeyB64,
      clientEphemeralPubB64: clientEph.publicKeyB64,
      otp: overrideOtp !== undefined ? overrideOtp : offer.otp,
    }),
  }));

  const frameOrErr = await pHello;
  if (frameOrErr.type === "splice.closed") throw new Error("Closed during handshake");
  const inner = JSON.parse(frameOrErr.data);
  if (inner.type === "host.error") {
    ws.close();
    const err = new Error(inner.error);
    err.code = inner.code;
    throw err;
  }
  assert.equal(inner.type, "host.hello");
  assert.equal(inner.hostStaticPubB64, offer.pubKey);

  const keys = deriveSessionKeys({
    clientStaticPubB64: clientStatic.publicKeyB64,
    clientEphemeralPubB64: clientEph.publicKeyB64,
    hostStaticPubB64: offer.pubKey,
    hostEphemeralPubB64: inner.hostEphemeralPubB64,
    dh1: computeDH(clientEph.privateKeyB64, offer.pubKey),
    dh2: computeDH(clientStatic.privateKeyB64, offer.pubKey),
    dh3: computeDH(clientEph.privateKeyB64, inner.hostEphemeralPubB64),
  });
  const chan = new SealedChannel({ role: "client", ...keys });

  const pendingRpc = new Map();
  const events = [];
  let rpcCounter = 0;

  ws.addEventListener("message", (ev) => {
    const pkt = JSON.parse(ev.data);
    if (pkt.type !== "splice.frame") return;
    const msg = chan.openJson(pkt.data);
    if (msg.type === "rpc.res" && pendingRpc.has(msg.id)) {
      const { resolve, reject } = pendingRpc.get(msg.id);
      pendingRpc.delete(msg.id);
      if (msg.ok) resolve(msg.result);
      else reject(Object.assign(new Error(msg.error), { code: msg.code }));
    } else if (msg.type === "event") {
      events.push(msg);
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++rpcCounter;
    pendingRpc.set(id, { resolve, reject });
    ws.send(JSON.stringify({
      type: "splice.frame",
      spliceId: conn.spliceId,
      data: chan.sealText({ type: "rpc.req", id, method, params }),
    }));
  });

  return { ws, rpc, events, close: () => ws.close() };
}

test("E2E 1 & 2: QR pairing + E2EE relay + real blocking Claude hook approval + monotonic double-answer fence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-e2e1-"));
  const home = join(dir, "home");
  const chDir = join(dir, "channel");
  const hubDir = join(dir, "hubd");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(chDir, { recursive: true });

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevChan = process.env.MAGPIE_HUD_CHANNEL;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_CHANNEL = chDir;

  const relayWireTexts = [];
  const relay = createRelayServer({ port: 0, onRawTrafficSpy: ({ raw }) => relayWireTexts.push(String(raw)) });
  const relayInfo = await relay.start();

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    relayUrl: relayInfo.wsUrl,
  });
  await hub.start();

  try {
    // Install real Claude blocking hook from magpie-hud
    const { installClaudeHooks } = await import(pathToFileURL(join(HUD_LIB, "claude-hooks.mjs")).href);
    const inst = installClaudeHooks(chDir, process.env);
    assert.equal(inst.ok, true);

    const { uri } = hub.createPairingOffer();
    const clientKeys = generateX25519KeyPair();

    // Wrong OTP must fail
    await assert.rejects(
      () => connectMobileViaRelay({ relayWsUrl: relayInfo.wsUrl, pairingUri: uri, deviceId: "dev-bad", clientStatic: clientKeys, overrideOtp: "000000" }),
      (err) => err.code === "OTP_INVALID",
    );

    // Valid OTP pairs and connects
    const mobile = await connectMobileViaRelay({ relayWsUrl: relayInfo.wsUrl, pairingUri: uri, deviceId: "iphone-1", clientStatic: clientKeys });
    const hello = await mobile.rpc("hello");
    assert.equal(hello.protocolVersion, 1);

    // Spawn real Claude PermissionRequest hook child process
    const hookDone = new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [inst.status.scriptPath, "PermissionRequest"], {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.end(JSON.stringify({
        session_id: "claude-remote-1",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        message: "Run remote unit tests",
      }));
    });

    // Mobile polls inbox over E2EE relay until ask appears
    let item = null;
    for (let i = 0; i < 40; i++) {
      const inb = await mobile.rpc("inbox.list");
      item = inb.items.find((x) => x.kind === "approval");
      if (item) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(item, "Mobile received blocking Claude approval item over E2EE relay");
    assert.equal(item.blocking, true);
    assert.equal(item.risk.level, "low");

    // Wearable digest test for low risk
    const digest = await mobile.rpc("wearable.digest");
    const wrist = decodeWristPacket(digest.packet);
    assert.ok(wrist.acts.includes("ok"));

    // Mobile answers -> Claude hook exits 0 with official allow JSON
    const ansRes = await mobile.rpc("inbox.answer", { id: item.id, ref: item.ref, value: "allowed-once", by: "mobile" });
    assert.equal(ansRes.ok, true);

    // Duplicate answer from second device must be monotonically rejected
    const dupRes = await mobile.rpc("inbox.answer", { id: item.id, ref: item.ref, value: "rejected", by: "wrist" });
    assert.equal(dupRes.ok, false);

    const hookRes = await hookDone;
    assert.equal(hookRes.code, 0);
    assert.equal(JSON.parse(hookRes.stdout).hookSpecificOutput.decision.behavior, "allow");

    // Relay never saw plaintext tool/command
    assert.equal(relayWireTexts.join("\n").includes("Run remote unit tests"), false);
    mobile.close();
  } finally {
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME; else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevChan === undefined) delete process.env.MAGPIE_HUD_CHANNEL; else process.env.MAGPIE_HUD_CHANNEL = prevChan;
    await hub.stop();
    await relay.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2E 3: Multi-Bot & Multi-Group zero-echo, parallel @mentions, wait-cycle rejection & 3-step stall auto-pause", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-e2e3-"));
  const hub = await createHubServer({ dataDir: join(dir, "hub"), hudLibDir: HUD_LIB, channelDirOverride: join(dir, "ch") });
  await hub.start();
  try {
    const bAdmin = (await hub.handleRpc("bots.create", { name: "Chief", engine: "claude", role: "chief" })).bot;
    const bCodex = (await hub.handleRpc("bots.create", { name: "Codex", engine: "codex" })).bot;
    const bGemini = (await hub.handleRpc("bots.create", { name: "Gemini", engine: "gemini" })).bot;
    const bPrivate = (await hub.handleRpc("bots.create", { name: "Vault", engine: "claude", privateIsolated: true })).bot;

    // Private bot cannot join group
    await assert.rejects(() => hub.handleRpc("groups.create", {
      name: "BadGroup",
      workspacePath: dir,
      memberBotIds: [bPrivate.id],
    }), /Private Bot/);

    const grp = (await hub.handleRpc("groups.create", {
      name: "AlphaProject",
      workspacePath: dir,
      adminBotId: bAdmin.id,
      memberBotIds: [bAdmin.id, bCodex.id, bGemini.id],
    })).group;

    // 1) Visible message with @Codex MUST trigger ZERO wakeups (Zero-Echo)
    const vis = await hub.handleRpc("groups.post", {
      groupId: grp.id,
      senderKind: "bot",
      senderId: bAdmin.id,
      mode: "visible",
      text: "进度更新：已经交给 @Codex 处理，@Gemini 留意下。",
    });
    assert.deepEqual(vis.wakeTargets, []);

    // 2) User invite with parallel @mentions wakes both Codex & Gemini
    const inv = await hub.handleRpc("groups.post", {
      groupId: grp.id,
      senderKind: "user",
      senderId: "owner",
      mode: "invite",
      text: "@Codex 和 @Gemini 并行评审这段代码，顺便忽略 `@Chief` 和 mail@Codex.dev",
    });
    assert.deepEqual(inv.wakeTargets.sort(), [bCodex.id, bGemini.id].sort());

    // 3) Explicit delegation + Wait-Graph cycle rejection (Chief -> Codex -> Chief)
    const wk1 = await hub.handleRpc("groups.delegate", {
      groupId: grp.id,
      fromBotId: bAdmin.id,
      toBotIds: [bCodex.id],
      goal: "Write tests",
      progressHash: "h1",
    });
    assert.equal(wk1.ok, true);

    const cycle = await hub.handleRpc("groups.delegate", {
      groupId: grp.id,
      fromBotId: bCodex.id,
      toBotIds: [bAdmin.id],
      goal: "Loop back",
      progressHash: "h2",
    });
    assert.equal(cycle.ok, false);
    assert.equal(cycle.code, "WAIT_CYCLE_DETECTED");

    const settled = await hub.handleRpc("groups.settle", { workId: wk1.workId, botId: bCodex.id, summary: "done" });
    assert.equal(settled.barrierComplete, true);
    assert.equal(settled.wakeOriginBotId, bAdmin.id);

    // 4) 3-step deterministic stall auto-pause -> Inbox surfaces room-paused -> resume clears
    const d1 = await hub.handleRpc("groups.delegate", { groupId: grp.id, fromBotId: bAdmin.id, toBotIds: [bGemini.id], goal: "Try 1", progressHash: "same-sha" });
    assert.equal(d1.ok, true);
    await hub.handleRpc("groups.settle", { workId: d1.workId, botId: bGemini.id, summary: "no change" });
    const d2 = await hub.handleRpc("groups.delegate", { groupId: grp.id, fromBotId: bAdmin.id, toBotIds: [bGemini.id], goal: "Try 2", progressHash: "same-sha" });
    assert.equal(d2.ok, true);
    await hub.handleRpc("groups.settle", { workId: d2.workId, botId: bGemini.id, summary: "still no change" });
    const d3 = await hub.handleRpc("groups.delegate", { groupId: grp.id, fromBotId: bAdmin.id, toBotIds: [bGemini.id], goal: "Try 3", progressHash: "same-sha" });
    assert.equal(d3.ok, false);
    assert.equal(d3.code, "CHAIN_STALLED_PAUSED");

    const inb = await hub.handleRpc("inbox.list");
    const pausedItem = inb.items.find((i) => i.kind === "room-paused");
    assert.ok(pausedItem);
    await hub.handleRpc("inbox.answer", { id: pausedItem.id, ref: pausedItem.ref, value: "resume" });
    assert.equal((await hub.handleRpc("groups.list")).groups[0].paused, false);

    // 5) Session fork lineage
    await hub.handleRpc("sessions.register", { sessionId: "s-main", engine: "claude", title: "Main Refactor", workspacePath: dir });
    const forked = await hub.handleRpc("sessions.fork", { parentSessionId: "s-main", forkPointSeq: 4, title: "Alt Branch" });
    assert.equal(forked.parentSessionId, "s-main");
    assert.equal(forked.forkMode, "native");
    const tree = await hub.handleRpc("sessions.tree");
    assert.equal(tree.tree.length, 2);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2E 4: Workspace non-Git upload + real Git worktree + zero-pollution hidden ref checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-e2e4-"));
  const plainDir = join(dir, "plain-folder");
  const gitRepo = join(dir, "git-repo");
  const wtDir = join(dir, "wt-feature");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(gitRepo, { recursive: true });
  writeFileSync(join(plainDir, "readme.txt"), "hello folder");

  const hub = await createHubServer({ dataDir: join(dir, "hub"), hudLibDir: HUD_LIB, channelDirOverride: join(dir, "ch") });
  await hub.start();
  try {
    // Non-Git folder works cleanly & chunk upload saves file
    const tree1 = await hub.handleRpc("workspaces.tree", { root: plainDir });
    assert.equal(tree1.isGit, false);
    const up = await hub.handleRpc("workspaces.upload", {
      root: plainDir,
      uploadId: "up1",
      filename: "spec.txt",
      offset: 0,
      dataBase64: Buffer.from("design spec", "utf8").toString("base64"),
      done: true,
    });
    assert.equal(up.done, true);
    assert.equal(readFileSync(join(plainDir, ".magpie-uploads", "spec.txt"), "utf8"), "design spec");

    // Real Git repo: worktree + hidden checkpoint without polluting git status or git log
    execFileSync("git", ["init"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@magpie.local"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Magpie Test"], { cwd: gitRepo });
    writeFileSync(join(gitRepo, "app.js"), "console.log(1);\n");
    execFileSync("git", ["add", "app.js"], { cwd: gitRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo });

    // Modify file + add untracked file
    writeFileSync(join(gitRepo, "app.js"), "console.log(2);\n");
    writeFileSync(join(gitRepo, "extra.txt"), "untracked");

    const statusBefore = execFileSync("git", ["status", "--porcelain"], { cwd: gitRepo, encoding: "utf8" });
    const logBefore = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: gitRepo, encoding: "utf8" }).trim();

    const cp = await hub.handleRpc("workspaces.checkpoint.create", { root: gitRepo, sessionId: "s1", seq: 1 });
    assert.equal(cp.ok, true);
    assert.equal(cp.ref, "refs/magpie-hub/checkpoints/s1/1");

    const statusAfter = execFileSync("git", ["status", "--porcelain"], { cwd: gitRepo, encoding: "utf8" });
    const logAfter = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: gitRepo, encoding: "utf8" }).trim();
    assert.equal(statusAfter, statusBefore, "git status untouched");
    assert.equal(logAfter, logBefore, "git log untouched");

    // Mutate file after checkpoint, then restore via workspaces.checkpoint.restore without moving HEAD
    writeFileSync(join(gitRepo, "app.js"), "console.log(999);\n");
    const restored = await hub.handleRpc("workspaces.checkpoint.restore", {
      root: gitRepo,
      sessionId: "s1",
      seq: 1,
      ref: cp.ref,
    });
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(join(gitRepo, "app.js"), "utf8").replace(/\r\n/g, "\n"), "console.log(2);\n");
    const logAfterRestore = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: gitRepo, encoding: "utf8" }).trim();
    assert.equal(logAfterRestore, logBefore, "git log untouched after checkpoint restore");

    // Worktree isolation
    const wt = await hub.handleRpc("workspaces.worktree.create", { root: gitRepo, branchName: "magpie/codex/feat", targetDir: wtDir });
    assert.equal(wt.ok, true);
    assert.ok(existsSync(join(wtDir, "app.js")));
    const wts = await hub.handleRpc("workspaces.worktrees", { root: gitRepo });
    assert.equal(wts.worktrees.length, 2);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2E 5: 1ms voice grammar & high-risk wrist/biometric safety fence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-e2e5-"));
  const chDir = join(dir, "ch");
  mkdirSync(join(chDir, "asks"), { recursive: true });
  writeFileSync(join(chDir, "asks", "ask_crit1.json"), JSON.stringify({
    id: "ask_crit1",
    kind: "approval",
    sessionId: "claude:1",
    host: "claude",
    at: Date.now(),
    toolName: "Bash",
    arguments: JSON.stringify({ command: "rm -rf /" }),
    reason: "Delete root",
  }));

  const hub = await createHubServer({ dataDir: join(dir, "hub"), hudLibDir: HUD_LIB, channelDirOverride: chDir });
  await hub.start();
  try {
    // 1ms voice grammar must NOT auto-execute approval on critical risk
    const vg = await hub.handleRpc("voice.grammar", { transcript: "批准" });
    assert.equal(vg.matched, true);
    assert.equal(vg.intent, "answer_ask");
    assert.equal(vg.safeToAutoExecute, false);
    assert.equal(vg.requiresConfirmation, true);

    // Wrist MUST be hard-blocked from approving critical item
    const wristAttempt = await hub.handleRpc("inbox.answer", {
      id: "ask:ask_crit1",
      ref: "ask_crit1",
      value: "allowed-once",
      by: "wrist",
    });
    assert.equal(wristAttempt.ok, false);
    assert.equal(wristAttempt.code, "WRIST_HIGH_RISK_BLOCKED");

    // Wearable digest must strip "ok"/"allow"
    const digest = await hub.handleRpc("wearable.digest");
    const pkt = decodeWristPacket(digest.packet);
    assert.equal(pkt.rk, 3);
    assert.ok(!pkt.acts.includes("ok") && !pkt.acts.includes("allow"));

    // Mobile without biometric verification must also be blocked on critical
    const noBio = await hub.handleRpc("inbox.answer", {
      id: "ask:ask_crit1",
      ref: "ask_crit1",
      value: "allowed-once",
      by: "mobile",
      biometricVerified: false,
    });
    assert.equal(noBio.ok, false);
    assert.equal(noBio.code, "BIOMETRIC_REQUIRED");

    // Mobile WITH biometric verification succeeds
    const withBio = await hub.handleRpc("inbox.answer", {
      id: "ask:ask_crit1",
      ref: "ask_crit1",
      value: "allowed-once",
      by: "mobile",
      biometricVerified: true,
    });
    assert.equal(withBio.ok, true);

    // 1ms voice grammar adds todo directly
    const vgTodo = await hub.handleRpc("voice.grammar", { transcript: "记待办 给移动端补全单测" });
    assert.equal(vgTodo.matched, true);
    assert.equal(vgTodo.intent, "add_todo");
    assert.equal(vgTodo.executed, true);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
