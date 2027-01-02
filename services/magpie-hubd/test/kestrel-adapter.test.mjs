import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UnifiedInboxEngine } from "../src/inbox-engine.mjs";
import { AgentHub, buildAgentCommand } from "../src/agent-hub.mjs";

describe("magpie-hubd Kestrel adapter", () => {
  it("merges Kestrel pending asks with normal channel asks and enforces biometric/wrist risk gates", async () => {
    const answered = [];
    const hudAdapter = {
      pendingAsks: () => [
        {
          id: "ask_claude_1",
          kind: "approval",
          host: "claude",
          sessionId: "c-1",
          toolName: "Bash",
          reason: "ls",
          risk: { level: "low", reason: "" },
        },
      ],
      kestrelPendingAsks: async () => [
        {
          id: "kestrel_ap_42",
          kind: "approval",
          host: "kestrel",
          sessionId: "ks-1",
          toolName: "proc_exec",
          reason: "Drop production table",
          risk: { level: "critical", reason: "destructive" },
        },
      ],
      answerAsk: async (id, value, opts) => {
        answered.push({ source: "channel", id, value, opts });
        return { ok: true };
      },
      answerKestrelAsk: async (id, value, opts) => {
        answered.push({ source: "kestrel", id, value, opts });
        return { ok: true, id };
      },
      providerQuotas: () => ({ providers: [] }),
    };
    const botGroupEngine = {
      listPausedGroups: () => [],
      resumeGroupChain: () => null,
    };

    const engine = new UnifiedInboxEngine({ hudAdapter, botGroupEngine });
    const inbox = await engine.getInbox();
    assert.equal(inbox.counts.decide, 2);
    const ksItem = inbox.items.find((i) => i.ref === "kestrel_ap_42");
    assert.ok(ksItem);
    assert.equal(ksItem.host, "kestrel");
    assert.equal(ksItem.risk.biometricRequired, true);
    assert.equal(ksItem.risk.wristAllowEnabled, false);

    // Wrist allow blocked on critical Kestrel approval
    const wristRes = await engine.answerItem({
      id: "ask:kestrel_ap_42",
      value: "allowed-once",
      by: "wrist",
      biometricVerified: false,
    });
    assert.equal(wristRes.ok, false);
    assert.equal(wristRes.code, "WRIST_HIGH_RISK_BLOCKED");

    // Mobile without biometric blocked on critical Kestrel approval
    const noBioRes = await engine.answerItem({
      id: "ask:kestrel_ap_42",
      value: "allowed-once",
      by: "mobile",
      biometricVerified: false,
    });
    assert.equal(noBioRes.ok, false);
    assert.equal(noBioRes.code, "BIOMETRIC_REQUIRED");

    // Biometric verified routes to Kestrel bridge
    const okRes = await engine.answerItem({
      id: "ask:kestrel_ap_42",
      value: "allowed-once",
      by: "mobile",
      biometricVerified: true,
    });
    assert.equal(okRes.ok, true);
    assert.equal(answered.length, 1);
    assert.equal(answered[0].source, "kestrel");
    assert.equal(answered[0].id, "kestrel_ap_42");

    // Normal channel ask remains routed to file channel
    const chRes = await engine.answerItem({
      id: "ask:ask_claude_1",
      value: "allowed-once",
      by: "mobile",
    });
    assert.equal(chRes.ok, true);
    assert.equal(answered[1].source, "channel");
    assert.equal(answered[1].id, "ask_claude_1");
  });

  it("builds safe shell:false kestrel CLI command", () => {
    const built = buildAgentCommand({
      engine: "kestrel",
      prompt: "status check",
      resumeSessionId: "ks-99",
      modelId: "deepseek-chat",
    });
    assert.equal(built.cmd, "kestrel");
    assert.deepEqual(built.args, ["chat", "status check", "--session", "ks-99", "--model", "deepseek-chat"]);
  });

  it("routes AgentHub engine=kestrel turns via HTTP kestrelSender without spawning CLI", async () => {
    const events = [];
    const calls = [];
    let spawnCalled = false;
    const hub = new AgentHub({
      spawnRunner: () => {
        spawnCalled = true;
        throw new Error("should not spawn CLI for kestrel engine");
      },
      kestrelSender: async (args) => {
        calls.push(args);
        return { ok: true, sessionId: "ks-live-1", reply: "Kestrel HTTP reply ok" };
      },
      onEvent: (ev) => events.push(ev),
    });

    const res = hub.sendTurn({
      sessionKey: "ks-session-1",
      engine: "kestrel",
      prompt: "ping kestrel",
      resumeSessionId: "ks-live-1",
      modelId: "deepseek-chat",
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, "running");
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(spawnCalled, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, "ks-live-1");
    assert.equal(calls[0].text, "ping kestrel");
    assert.equal(calls[0].model, "deepseek-chat");
    assert.deepEqual(
      events.map((e) => e.type),
      ["turn.started", "agent.delta", "turn.done"],
    );
    assert.equal(events[1].text, "Kestrel HTTP reply ok");
    assert.equal(events[2].sessionId, "ks-live-1");

    // Offline / failure path emits turn.error cleanly
    const errEvents = [];
    const errHub = new AgentHub({
      kestrelSender: async () => ({ ok: false, error: "kestrel offline" }),
      onEvent: (ev) => errEvents.push(ev),
    });
    errHub.sendTurn({ sessionKey: "ks-err", engine: "kestrel", prompt: "hi" });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      errEvents.map((e) => e.type),
      ["turn.started", "turn.error"],
    );
    assert.equal(errEvents[1].error, "kestrel offline");
  });
});
