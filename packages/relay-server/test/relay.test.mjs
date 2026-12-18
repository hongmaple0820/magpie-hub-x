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
