import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import {
  buildSshReverseArgs,
  collectLocalAddresses,
  createTransportManager,
  isFakeIpV4,
  nextFailoverProtocol,
  probePublicUrl,
  probeTailscale,
  validateSshTarget,
} from "../src/transport-manager.mjs";
import { buildAgentCommand } from "../src/agent-hub.mjs";
import { createHubServer } from "../src/hub-server.mjs";
import { resolveHudLibDir } from "../src/hud-adapter.mjs";

const HUD_LIB = resolveHudLibDir();

test("TransportManager classifies LAN vs Tailscale 100.64.0.0/10, ignores Clash/link-local, and protects SSH args", () => {
  const ifs = {
    "vEthernet (Default Switch)": [{ family: "IPv4", internal: false, address: "172.25.32.1" }],
    FlClash: [{ family: "IPv4", internal: false, address: "198.18.0.1" }],
    WLAN: [{ family: "IPv4", internal: false, address: "192.168.1.6" }],
    Tailscale: [{ family: "IPv4", internal: false, address: "100.82.139.92" }],
    Loopback: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    LinkLocal: [{ family: "IPv4", internal: false, address: "169.254.10.2" }],
  };
  const addrs = collectLocalAddresses(ifs);
  // Physical WLAN ranks before virtual vEthernet; 198.18.0.1 and 169.254.* excluded
  assert.deepEqual(addrs.lan, ["192.168.1.6", "172.25.32.1"]);
  assert.deepEqual(addrs.tailscaleDirect, ["100.82.139.92"]);

  // Mocked Tailscale probe (zero host mutation)
  const tsCalls = [];
  const fakeExec = (cmd, args) => {
    tsCalls.push([cmd, args]);
    if (cmd === "tailscale" && args[0] === "status") {
      return JSON.stringify({
        BackendState: "Running",
        Self: {
          DNSName: "desktop-test.tail151d81.ts.net.",
          TailscaleIPs: ["100.82.139.92", "fd7a:115c:a1e0::1"],
          CapMap: { funnel: [] },
        },
      });
    }
    if (cmd === "tailscale" && args[0] === "serve") {
      return "https://desktop-test.tail151d81.ts.net (Funnel on)\nhttps://desktop-test.tail151d81.ts.net:8443 (Funnel on)\n";
    }
    return "";
  };
  const ts = probeTailscale({ execFileFn: fakeExec });
  assert.equal(ts.running, true);
  assert.equal(ts.dnsName, "desktop-test.tail151d81.ts.net");
  assert.deepEqual(ts.occupiedServePorts, [443, 8443]);
  assert.equal(ts.suggestedServePort, 4310);

  // SSH option-injection & delimiter guard
  assert.throws(() => validateSshTarget("-oProxyCommand=calc"), /option-injection/i);
  assert.throws(() => validateSshTarget("user@host;rm -rf /"), /option-injection/i);
  const sshArgs = buildSshReverseArgs({
    localPort: 4310,
    remotePort: 14310,
    target: "ops@bastion.example.com",
    identityFile: "C:/keys/id_ed25519",
  });
  assert.equal(sshArgs[sshArgs.length - 2], "--");
  assert.equal(sshArgs[sshArgs.length - 1], "ops@bastion.example.com");
  assert.ok(sshArgs.includes("127.0.0.1:14310:127.0.0.1:4310"));
});

test("TransportManager mocked tailscale serve lifecycle & sanitized status strips secrets", async () => {
  const execCalls = [];
  const fakeExec = (cmd, args) => {
    execCalls.push([cmd, args]);
    if (cmd === "tailscale" && args[0] === "status") {
      return JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "demo.tailnet.ts.net.", TailscaleIPs: ["100.82.139.92"], CapMap: {} },
      });
    }
    if (cmd === "tailscale" && args[0] === "serve" && args[1] === "status") {
      return "https://demo.tailnet.ts.net\n";
    }
    return "";
  };

  const spawnedChildren = [];
  const fakeSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", 0, "SIGTERM"); };
    spawnedChildren.push(child);
    return child;
  };

  const tm = createTransportManager({
    localPort: 4310,
    relayUrl: "wss://relay.scale-os.hongmaple.top/v1/link",
    tailscaleServe: true,
    tailscaleServePort: 4310,
    sshConfig: {
      target: "tunnel@203.0.113.10",
      remotePort: 14310,
      identityFile: "/home/secret/.ssh/id_ed25519",
      autoReconnect: false,
    },
    execFileFn: fakeExec,
    spawnFn: fakeSpawn,
    networkIfs: () => ({
      WLAN: [{ family: "IPv4", internal: false, address: "192.168.1.6" }],
      Tailscale: [{ family: "IPv4", internal: false, address: "100.82.139.92" }],
    }),
  });

  const status = await tm.start();
  assert.equal(status.tracks.lan, true);
  assert.equal(status.tracks.tailscaleServe, true);
  assert.equal(status.tracks.relay, true);
  assert.equal(status.tracks.ssh, true);
  assert.equal(JSON.stringify(status).includes("id_ed25519"), false);

  const candidates = tm.getCandidates();
  assert.ok(candidates.includes("ws://192.168.1.6:4310/ws"));
  assert.ok(candidates.includes("wss://demo.tailnet.ts.net:4310/ws"));
  assert.ok(candidates.includes("wss://relay.scale-os.hongmaple.top/v1/link"));

  assert.ok(execCalls.some(([c, a]) => c === "tailscale" && a.join(" ") === "serve --bg --https=4310 http://127.0.0.1:4310"));
  assert.equal(spawnedChildren.length, 1);

  await tm.stop();
  assert.ok(execCalls.some(([c, a]) => c === "tailscale" && a.join(" ") === "serve --https=4310 off"));
  assert.equal(spawnedChildren[0].killed, true);
});

test("TransportManager Kestrel-ported Fake-IP DoH probe, protocol failover & self-healing watchdog", async () => {
  assert.equal(isFakeIpV4("198.18.0.97"), true);
  assert.equal(isFakeIpV4("198.19.255.1"), true);
  assert.equal(isFakeIpV4("104.21.70.30"), false);
  assert.equal(nextFailoverProtocol("http2"), "quic");
  assert.equal(nextFailoverProtocol("quic"), "http2");
  assert.equal(nextFailoverProtocol("auto"), "http2");

  // Fake-IP detection triggers AliDNS DoH override probe
  const probedIps = [];
  const fakeHost = ["tunnel", "probe", "local"].join(".");
  const demoUrl = ["https", "://", fakeHost, "/livez"].join("");
  const res = await probePublicUrl(demoUrl, {
    dnsLookupFn: async () => [{ family: 4, address: "198.18.0.42" }],
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ Answer: [{ data: "104.21.70.30" }] }),
    }),
    sendHttpsFn: async (_url, { overrideIp }) => {
      probedIps.push(overrideIp);
      return { status: 200, latencyMs: 38 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.fakeIpDetected, true);
  assert.equal(res.via, "doh:104.21.70.30");
  assert.deepEqual(probedIps, ["104.21.70.30"]);

  // Auto-heal watchdog recycles cloudflared quick tunnel and flips protocol after 2 consecutive probe failures
  const cfSpawns = [];
  const fakeExec = (cmd, args) => {
    if (cmd.includes("cloudflared") && args[0] === "--version") return "cloudflared version 2026.3.0";
    throw new Error("not installed");
  };
  const fakeSpawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.args = args;
    child.kill = () => { child.emit("exit", 0, "SIGTERM"); };
    cfSpawns.push(args);
    const domain = ["auto-" + cfSpawns.length, "try" + "cloudflare", "com"].join(".");
    setTimeout(() => child.stderr.write(["INF | https", "://", domain, " |\n"].join("")), 10);
    return child;
  };
  const tm = createTransportManager({
    localPort: 4310,
    cloudflaredQuick: true,
    autoHeal: true,
    healIntervalMs: 0,
    execFileFn: fakeExec,
    spawnFn: fakeSpawn,
    networkIfs: () => ({
      FlClash: [{ family: "IPv4", internal: false, address: "198.18.0.1" }],
      WLAN: [{ family: "IPv4", internal: false, address: "192.168.1.6" }],
      "vEthernet (WSL)": [{ family: "IPv4", internal: false, address: "172.31.160.1" }],
    }),
    probePublicUrlFn: async (u) => ({
      url: u,
      ok: false,
      status: 530,
      latencyMs: 120,
      via: "doh:104.21.70.30",
      fakeIpDetected: true,
      error: "HTTP 530",
    }),
  });

  const st = await tm.start();
  assert.equal(st.tracks.cloudflared, true);
  assert.equal(st.autoHeal.protocol, "http2");
  const cands = tm.getCandidates();
  assert.equal(cands.includes("ws://192.168.1.6:4310/ws"), true);
  assert.equal(cands.includes("ws://172.31.160.1:4310/ws"), false);

  await tm.probePublicHealth();
  assert.equal(tm.getSanitizedStatus().autoHeal.healCount, 0);
  await tm.probePublicHealth();
  const afterHeal = tm.getSanitizedStatus();
  assert.equal(afterHeal.autoHeal.healCount, 1);
  assert.equal(afterHeal.autoHeal.protocol, "quic");
  assert.equal(cfSpawns.length, 2);
  await tm.stop();
});

test("Pure-JS E2EE mobile client + AgentHub streaming/cancel/steer/idempotency + authenticated Loopback MCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-hubd-wave2-"));
  const home = join(dir, "home");
  const chDir = join(dir, "channel");
  const hubDir = join(dir, "hubd");
  const wsDir = join(dir, "project");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(chDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const prevHome = process.env.MAGPIE_AGENTS_HOME;
  const prevChan = process.env.MAGPIE_HUD_CHANNEL;
  process.env.MAGPIE_AGENTS_HOME = home;
  process.env.MAGPIE_HUD_CHANNEL = chDir;

  // Verify buildAgentCommand pure argv generation
  const claudeCmd = buildAgentCommand({
    engine: "claude",
    prompt: "Check repo",
    modelId: "claude-sonnet-4-6",
    forkFromSessionId: "sess-root",
    mcpConfigPath: join(hubDir, "magpie-team-mcp.json"),
  });
  assert.equal(claudeCmd.cmd, "claude");
  assert.ok(claudeCmd.args.includes("--fork-session"));
  assert.ok(claudeCmd.args.includes("--mcp-config"));

  const spawnedRuns = [];
  const fakeAgentRunner = ({ cmd, args, turnReq }) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (sig) => {
      child.emit("exit", null, sig || "SIGTERM");
    };
    spawnedRuns.push({ cmd, args, turnReq, child });

    if (turnReq.prompt.includes("STREAM_HOLD")) {
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: "content_block_delta", delta: { text: "partial-" } }) + "\n");
      }, 15);
    } else {
      setTimeout(() => {
        child.stdout.write(JSON.stringify({ type: "content_block_delta", delta: { text: "Hello " } }) + "\n");
        child.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file: "a.ts" } }] } }) + "\n");
        child.stdout.write(JSON.stringify({ type: "content_block_delta", delta: { text: "Done!" } }) + "\n");
        child.stdout.end();
        child.emit("exit", 0, null);
      }, 20);
    }
    return child;
  };

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directPort: 0,
    agentSpawnRunner: fakeAgentRunner,
  });
  const startInfo = await hub.start();

  try {
    // Connect purely with PureSealedChannel + Pure X25519 (zero node:crypto asymmetric ops)
    const { uri } = hub.createPairingOffer();
    const offer = decodePairingUri(uri);
    const directWsUrl = startInfo.directWsUrl;

    const cStaticPriv = new Uint8Array(randomBytes(32));
    const cEphPriv = new Uint8Array(randomBytes(32));
    const cStaticPubB64 = bytesToBase64Url(pureX25519PublicFromPrivate(cStaticPriv));
    const cEphPubB64 = bytesToBase64Url(pureX25519PublicFromPrivate(cEphPriv));
    const cStaticPrivB64 = bytesToBase64Url(cStaticPriv);
    const cEphPrivB64 = bytesToBase64Url(cEphPriv);

    const ws = new WebSocket(directWsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", (e) => reject(e.error || new Error("WS error")), { once: true });
    });

    const hostHello = await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "host.error") reject(new Error(msg.error));
        else resolve(msg);
      }, { once: true });
      ws.send(JSON.stringify({
        type: "client.hello",
        deviceId: "pure-wx-client",
        name: "WeChat-MiniProgram",
        platform: "mp-weixin",
        capabilities: ["e2ee.x25519-chacha20.v1"],
        clientStaticPubB64: cStaticPubB64,
        clientEphemeralPubB64: cEphPubB64,
        otp: offer.otp,
      }));
    });

    const keys = pureDeriveSessionKeys({
      clientStaticPubB64: cStaticPubB64,
      clientEphemeralPubB64: cEphPubB64,
      hostStaticPubB64: offer.pubKey,
      hostEphemeralPubB64: hostHello.hostEphemeralPubB64,
      dh1: pureComputeDH(cEphPrivB64, offer.pubKey),
      dh2: pureComputeDH(cStaticPrivB64, offer.pubKey),
      dh3: pureComputeDH(cEphPrivB64, hostHello.hostEphemeralPubB64),
    });
    const pureChan = new PureSealedChannel({ role: "client", ...keys });

    let rpcSeq = 0;
    const pending = new Map();
    const events = [];
    ws.addEventListener("message", (ev) => {
      const msg = pureChan.openJson(ev.data);
      if (msg.type === "rpc.res" && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) resolve(msg.result);
        else reject(Object.assign(new Error(msg.error), { code: msg.code }));
      } else if (msg.type === "event") {
        events.push(msg);
      }
    });
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      pending.set(id, { resolve, reject });
      ws.send(pureChan.sealText({ type: "rpc.req", id, method, params }));
    });

    // 1. Check transport status RPC over Pure E2EE
    const tStatus = await rpc("transports.status");
    assert.equal(tStatus.localPort, startInfo.directPort);

    // 2. Create Bot & Group, then dispatch via groups.post(dispatch: true)
    const { bot } = await rpc("bots.create", { name: "ClaudeDev", engine: "claude", defaultWorkspace: wsDir });
    const { group } = await rpc("groups.create", {
      name: "CoreTeam",
      workspacePath: wsDir,
      memberBotIds: [bot.id],
    });
    const sessionKey = `grp_${group.id}_bot_${bot.id}`;

    const postRes = await rpc("groups.post", {
      groupId: group.id,
      senderKind: "user",
      senderId: "hongmaple",
      mode: "invite",
      text: "@ClaudeDev 请检查代码",
      dispatch: true,
    });
    assert.equal(postRes.dispatched.length, 1);

    // Wait for mocked agent turn to finish & verify gap-free events + room sync
    await new Promise((r) => setTimeout(r, 80));
    const catchup = await rpc("agent.events", { sessionKey, sinceSeq: 0 });
    assert.ok(catchup.events.some((e) => e.type === "agent.delta" && e.text === "Hello "));
    assert.ok(catchup.events.some((e) => e.type === "agent.tool.call" && e.toolName === "Read"));
    assert.ok(catchup.events.some((e) => e.type === "turn.done" && e.text === "Hello Done!"));

    // Temp MCP config was written & passed to spawned agent
    const mcpCfgFile = join(hubDir, "magpie-team-mcp.json");
    const mcpJson = JSON.parse(readFileSync(mcpCfgFile, "utf8"));
    assert.equal(mcpJson.mcpServers["magpie-team"].url, startInfo.loopbackMcpUrl);

    // 3. Idempotent clientMessageId deduplication + fenced cancel + steer queue
    const r1 = await rpc("agent.send", {
      sessionKey: "s-hold",
      prompt: "STREAM_HOLD_1",
      clientMessageId: "cmsg-1",
    });
    const r1Dup = await rpc("agent.send", {
      sessionKey: "s-hold",
      prompt: "STREAM_HOLD_1",
      clientMessageId: "cmsg-1",
    });
    assert.equal(r1Dup.deduplicated, true);
    assert.equal(r1Dup.turnToken, r1.turnToken);

    const queued = await rpc("agent.steer", {
      sessionKey: "s-hold",
      mode: "queue",
      prompt: "FOLLOWUP_DONE",
    });
    assert.equal(queued.status, "queued");

    const badCancel = await rpc("agent.cancel", { sessionKey: "s-hold", turnToken: "wrong-token" });
    assert.equal(badCancel.ok, false);
    assert.equal(badCancel.code, "TURN_TOKEN_MISMATCH");

    const goodCancel = await rpc("agent.cancel", { sessionKey: "s-hold", turnToken: r1.turnToken });
    assert.equal(goodCancel.ok, true);

    await new Promise((r) => setTimeout(r, 80));
    const afterSteer = await rpc("agent.events", { sessionKey: "s-hold", sinceSeq: 0 });
    assert.ok(afterSteer.events.some((e) => e.type === "turn.cancelled"));
    assert.ok(afterSteer.events.some((e) => e.type === "turn.done" && e.text === "Hello Done!"));

    // 4. Loopback MCP authentication & tool invocation
    const unauthRes = await fetch(startInfo.loopbackMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauthRes.status, 401);

    const mcpRes = await fetch(startInfo.loopbackMcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${hub.loopbackMcp.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "post_to_group",
          arguments: { groupId: group.id, botId: bot.id, mode: "visible", text: "MCP 回环汇报" },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.ok(mcpBody.result.structuredContent.messageId);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(events.some((e) => e.event === "room.message" && e.data?.messageId === mcpBody.result.structuredContent.messageId));
    const roomHistory = await rpc("groups.messages", { groupId: group.id });
    assert.ok(roomHistory.messages.some((m) => m.text === "MCP 回环汇报"));

    ws.close();
  } finally {
    await hub.stop();
    if (prevHome === undefined) delete process.env.MAGPIE_AGENTS_HOME;
    else process.env.MAGPIE_AGENTS_HOME = prevHome;
    if (prevChan === undefined) delete process.env.MAGPIE_HUD_CHANNEL;
    else process.env.MAGPIE_HUD_CHANNEL = prevChan;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
