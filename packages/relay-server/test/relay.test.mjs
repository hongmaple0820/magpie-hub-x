import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelayServer } from "../src/relay.mjs";
import {
  SealedChannel,
  computeDH,
  deriveSessionKeys,
  generateX25519KeyPair,
} from "../../protocol/src/index.mjs";

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", (e) => reject(e.error || new Error("WS error")), { once: true });
  });
}

function nextJson(ws) {
  return new Promise((resolve) => {
    ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true });
  });
}

test("Relay splices E2EE traffic without ever seeing plaintext secrets or prompts", async () => {
  const seenWirePayloads = [];
  const relay = createRelayServer({
    port: 0,
    onRawTrafficSpy: ({ raw }) => seenWirePayloads.push(String(raw)),
  });
  const info = await relay.start();

  const hostKeys = generateX25519KeyPair();
  const hostEph = generateX25519KeyPair();
  const clientKeys = generateX25519KeyPair();
  const clientEph = generateX25519KeyPair();

  const hostWs = await openWs(info.wsUrl);
  const clientWs = await openWs(info.wsUrl);
  try {
    const pReg = nextJson(hostWs);
    hostWs.send(JSON.stringify({ type: "host.register", hostId: "pc-4090", hostPubKey: hostKeys.publicKeyB64 }));
    assert.equal((await pReg).type, "host.registered");

    // Health endpoint confirms host online
    const onlineRes = await fetch(`http://127.0.0.1:${info.port}/v1/hosts/pc-4090/online`);
    assert.equal((await onlineRes.json()).online, true);

    const pOpen = nextJson(hostWs);
    const pConn = nextJson(clientWs);
    clientWs.send(JSON.stringify({ type: "client.connect", hostId: "pc-4090", clientId: "iphone-17" }));
    const opened = await pOpen;
    const connected = await pConn;
    assert.equal(opened.spliceId, connected.spliceId);
    assert.equal(connected.hostPubKey, hostKeys.publicKeyB64);

    // Derive E2EE session channels
    const cDerived = deriveSessionKeys({
      clientStaticPubB64: clientKeys.publicKeyB64,
      clientEphemeralPubB64: clientEph.publicKeyB64,
      hostStaticPubB64: hostKeys.publicKeyB64,
      hostEphemeralPubB64: hostEph.publicKeyB64,
      dh1: computeDH(clientEph.privateKeyB64, hostKeys.publicKeyB64),
      dh2: computeDH(clientKeys.privateKeyB64, hostKeys.publicKeyB64),
      dh3: computeDH(clientEph.privateKeyB64, hostEph.publicKeyB64),
    });
    const hDerived = deriveSessionKeys({
      clientStaticPubB64: clientKeys.publicKeyB64,
      clientEphemeralPubB64: clientEph.publicKeyB64,
      hostStaticPubB64: hostKeys.publicKeyB64,
      hostEphemeralPubB64: hostEph.publicKeyB64,
      dh1: computeDH(hostKeys.privateKeyB64, clientEph.publicKeyB64),
      dh2: computeDH(hostKeys.privateKeyB64, clientKeys.publicKeyB64),
      dh3: computeDH(hostEph.privateKeyB64, clientEph.publicKeyB64),
    });
    const cChan = new SealedChannel({ role: "client", ...cDerived });
    const hChan = new SealedChannel({ role: "host", ...hDerived });

    const secretText = "TOP_SECRET_API_KEY_sk-123456_AND_PRIVATE_CODE_DIFF";
    const pHostFrame = nextJson(hostWs);
    clientWs.send(JSON.stringify({
      type: "splice.frame",
      spliceId: connected.spliceId,
      data: cChan.sealText({ action: "approve", secretText }),
    }));
    const hostGot = await pHostFrame;
    const decrypted = hChan.openJson(hostGot.data);
    assert.equal(decrypted.secretText, secretText);

    // Zero-knowledge assertion: plaintext NEVER appeared on relay wire
    const allWire = seenWirePayloads.join("\n");
    assert.equal(allWire.includes(secretText), false);
    assert.equal(allWire.includes("TOP_SECRET"), false);
  } finally {
    hostWs.close();
    clientWs.close();
    await relay.stop();
  }
});

test("Relay GET /v1/intel serves CORS, 8 providers, hot topics, :free models, cache & force=1 refresh", async () => {
  let upstreamCalls = 0;
  let round = 1;

  const mockFetch = async (url, init = {}) => {
    upstreamCalls += 1;
    const u = String(url);
    if (u.includes("aihot.news/api/mcp")) {
      const body = JSON.parse(String(init.body || "{}"));
      const name = body?.params?.name || "";
      if (name === "aihot_get_codex_resets") {
        const md = `## 正在等待生效的预告\n- 【额度重置】Codex 第${round}轮重置预告\n  预计：12-21 16:00\n## 最近 7 天\n- 【额度重置】Codex 已完成\n  确认帖：12-20 12:00`;
        return new Response(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: md }] } })}\n\n`,
          { status: 200 },
        );
      }
      if (name === "aihot_get_minimax_resets") {
        const md = `## 最近 7 天\n- 【额度重置】MiniMax 额度已刷新\n  确认帖：12-20 09:00`;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: md }] } }),
          { status: 200 },
        );
      }
      if (name === "aihot_get_hot_topics") {
        const md = `第 1 名：[Codex 发布新特性](https://aihot.news/items/1)\n第 2 名：[MiniMax 模型升级](https://aihot.news/items/2)`;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: md }] } }),
          { status: 200 },
        );
      }
      // Simulate partial AIHOT tool failure to ensure fault isolation
      return new Response("service unavailable", { status: 503 });
    }
    if (u.includes("status.moonshot.cn")) {
      return new Response(JSON.stringify({ status: { indicator: "none", description: "All Systems Operational" } }), { status: 200 });
    }
    if (u.includes("githubstatus.com")) {
      return new Response(JSON.stringify({ status: { indicator: "minor", description: "Degraded Performance" } }), { status: 200 });
    }
    if (u.includes("status.cursor.com")) {
      return new Response(JSON.stringify({ status: { indicator: "none", description: "Operational" } }), { status: 200 });
    }
    if (u.includes("openrouter.ai/api/v1/models")) {
      return new Response(
        JSON.stringify({
          data: [
            { id: "openrouter/auto", name: "Auto", pricing: { prompt: "0", completion: "0" } },
            { id: "deepseek/deepseek-r1:free", name: "DeepSeek R1 Free", context_length: 131072, pricing: { prompt: "0", completion: "0" } },
            { id: "openai/gpt-5", name: "GPT-5", context_length: 256000, pricing: { prompt: "0.00001", completion: "0.00003" } },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("upstream error", { status: 502 });
  };

  const relay = createRelayServer({ port: 0, intelFetchImpl: mockFetch });
  const info = await relay.start();
  const base = `http://127.0.0.1:${info.port}`;

  try {
    // 1. CORS preflight OPTIONS returns 204
    const optRes = await fetch(`${base}/v1/intel`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

    // 2. First GET /v1/intel aggregates all 8 providers + hot topics + :free models
    const r1 = await fetch(`${base}/v1/intel`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("access-control-allow-origin"), "*");
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.standalone, true);
    assert.equal(j1.resets.length, 8);
    assert.deepEqual(
      j1.resets.map((x) => x.provider),
      ["antigravity", "codex", "claude", "minimax", "grok", "kimi", "copilot", "cursor"],
    );

    const codex = j1.resets.find((x) => x.provider === "codex");
    assert.equal(codex.consensus, "ahead");
    assert.equal(codex.pendingTitle, "Codex 第1轮重置预告");
    assert.equal(codex.pendingWindow, "12-21 16:00");

    const minimax = j1.resets.find((x) => x.provider === "minimax");
    assert.equal(minimax.consensus, "single");
    assert.equal(minimax.latestTitle, "MiniMax 额度已刷新");

    const kimi = j1.resets.find((x) => x.provider === "kimi");
    assert.equal(kimi.consensus, "status-ok");
    assert.equal(kimi.vendorHealthy, true);

    const copilot = j1.resets.find((x) => x.provider === "copilot");
    assert.equal(copilot.consensus, "status-degraded");
    assert.equal(copilot.vendorHealthy, false);

    assert.equal(j1.hotTopics.length, 2);
    assert.equal(j1.hotTopics[0].title, "Codex 发布新特性");
    assert.equal(j1.freeCount, 1);
    assert.equal(j1.freeModels[0].id, "deepseek/deepseek-r1:free");

    const callsAfterFirst = upstreamCalls;
    assert.ok(callsAfterFirst >= 10);

    // 3. Cached GET /v1/intel hits 10m TTL cache with zero upstream calls
    const r2 = await fetch(`${base}/v1/intel`);
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.fetchedAt, j1.fetchedAt);
    assert.equal(upstreamCalls, callsAfterFirst, "cached response must not hit upstream");

    // 4. GET /v1/intel?force=1 bypasses cache and fetches fresh round
    round = 2;
    const r3 = await fetch(`${base}/v1/intel?force=1`);
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.ok(upstreamCalls > callsAfterFirst, "force=1 must re-fetch upstream");
    assert.equal(j3.resets.find((x) => x.provider === "codex").pendingTitle, "Codex 第2轮重置预告");
  } finally {
    await relay.stop();
  }
});
