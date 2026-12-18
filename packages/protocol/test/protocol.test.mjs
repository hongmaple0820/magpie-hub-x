import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  SealedChannel,
  computeDH,
  createMinimalWsServer,
  decodePairingUri,
  decodeWristPacket,
  deriveSessionKeys,
  encodePairingUri,
  encodeWristPacket,
  fingerprintPubKey,
  generateX25519KeyPair,
  validateBotProfile,
  validateGroupWorkspace,
} from "../src/index.mjs";

test("Noise-style X25519 dual-DH handshake + SealedChannel AEAD + zstd compression roundtrip", () => {
  const hostStatic = generateX25519KeyPair();
  const hostEph = generateX25519KeyPair();
  const clientStatic = generateX25519KeyPair();
  const clientEph = generateX25519KeyPair();

  const clientKeys = deriveSessionKeys({
    clientStaticPubB64: clientStatic.publicKeyB64,
    clientEphemeralPubB64: clientEph.publicKeyB64,
    hostStaticPubB64: hostStatic.publicKeyB64,
    hostEphemeralPubB64: hostEph.publicKeyB64,
    dh1: computeDH(clientEph.privateKeyB64, hostStatic.publicKeyB64),
    dh2: computeDH(clientStatic.privateKeyB64, hostStatic.publicKeyB64),
    dh3: computeDH(clientEph.privateKeyB64, hostEph.publicKeyB64),
  });

  const hostKeys = deriveSessionKeys({
    clientStaticPubB64: clientStatic.publicKeyB64,
    clientEphemeralPubB64: clientEph.publicKeyB64,
    hostStaticPubB64: hostStatic.publicKeyB64,
    hostEphemeralPubB64: hostEph.publicKeyB64,
    dh1: computeDH(hostStatic.privateKeyB64, clientEph.publicKeyB64),
    dh2: computeDH(hostStatic.privateKeyB64, clientStatic.publicKeyB64),
    dh3: computeDH(hostEph.privateKeyB64, clientEph.publicKeyB64),
  });

  assert.equal(clientKeys.transcriptHash, hostKeys.transcriptHash);
  const clientChan = new SealedChannel({ role: "client", ...clientKeys });
  const hostChan = new SealedChannel({ role: "host", ...hostKeys });

  // Small JSON message
  const sealed1 = clientChan.sealText({ cmd: "inbox.list", id: 1 });
  assert.deepEqual(hostChan.openJson(sealed1), { cmd: "inbox.list", id: 1 });

  // Replay must fail
  assert.throws(() => hostChan.openJson(sealed1), /Replay or out-of-order/);

  // Tamper must fail
  const largePayload = { text: "magpie-hub-x-".repeat(300) }; // > 1KB -> triggers zstd compression
  const sealedBin = hostChan.sealBinary(largePayload);
  assert.deepEqual(clientChan.openJson(sealedBin), largePayload);

  const tampered = Buffer.from(hostChan.sealBinary({ ok: true }));
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => clientChan.openJson(tampered));

  assert.equal(fingerprintPubKey(hostStatic.publicKeyB64).length, 16);
});

test("Pairing QR URI encode/decode + key shape validation", () => {
  const host = generateX25519KeyPair();
  const uri = encodePairingUri({
    hostId: "host_4090",
    hostName: "Home-4090",
    os: "win32",
    pubKey: host.publicKeyB64,
    otp: "948271",
    candidates: ["ws://192.168.1.20:4310", "wss://relay.example.com/v1/link"],
  });
  assert.ok(uri.startsWith("magpie://pair?v=1&code="));
  const decoded = decodePairingUri(uri);
  assert.equal(decoded.hostId, "host_4090");
  assert.equal(decoded.otp, "948271");
  assert.equal(decoded.candidates.length, 2);
  assert.throws(() => decodePairingUri("http://evil.example/?code=abc"));
});

test("WristPacket enforces <=256B and hard-strips ok/allow on rk >= 2", () => {
  const lowRaw = encodeWristPacket({ t: "ask", id: "a1", ag: "claude", rk: 0, s: "npm test", acts: ["ok", "no"] });
  assert.ok(Buffer.byteLength(lowRaw, "utf8") <= 256);
  assert.deepEqual(decodeWristPacket(lowRaw).acts, ["ok", "no"]);

  const critRaw = encodeWristPacket({
    t: "ask",
    id: "a2",
    ag: "claude",
    rk: 3,
    s: "rm -rf / " + "x".repeat(400),
    acts: ["ok", "allow", "no"],
  });
  assert.ok(Buffer.byteLength(critRaw, "utf8") <= 256);
  const decoded = decodeWristPacket(critRaw);
  assert.equal(decoded.rk, 3);
  assert.ok(!decoded.acts.includes("ok") && !decoded.acts.includes("allow"));
  assert.deepEqual(decoded.acts, ["no"]);
});

test("Schema validators guard Bot names & Group bounds", () => {
  assert.throws(() => validateBotProfile({ name: "all", engine: "claude" }), /reserved/);
  assert.throws(() => validateBotProfile({ name: "X", engine: "unknown-x" }), /Unsupported/);
  const bot = validateBotProfile({ name: "架构师小克", engine: "claude", role: "chief" });
  assert.equal(bot.engine, "claude");
  const grp = validateGroupWorkspace({ name: "项目主群", workspacePath: "E:/repo", memberBotIds: ["b1", "b1", "b2"] });
  assert.deepEqual(grp.memberBotIds, ["b1", "b2"]);
});

test("Minimal RFC6455 WebSocket server communicates cleanly with Node built-in WebSocket", async () => {
  const srv = http.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });
  const wss = createMinimalWsServer(srv, {
    path: "/ws",
    onConnection(ws) {
      ws.on("message", (data, isBin) => {
        if (isBin) ws.send(Buffer.concat([Buffer.from([0xaa]), Buffer.from(data)]));
        else ws.send("echo:" + data);
      });
    },
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();

  try {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => {
      client.addEventListener("open", resolve, { once: true });
      client.addEventListener("error", reject, { once: true });
    });

    const pText = new Promise((resolve) => {
      client.addEventListener("message", (ev) => resolve(ev.data), { once: true });
    });
    const big = "hello-".repeat(400);
    client.send(big);
    assert.equal(await pText, "echo:" + big);

    const pBin = new Promise((resolve) => {
      client.addEventListener("message", async (ev) => {
        const ab = await ev.data.arrayBuffer();
        resolve(Buffer.from(ab));
      }, { once: true });
    });
    client.send(new Uint8Array([1, 2, 3]));
    const echoedBin = await pBin;
    assert.deepEqual([...echoedBin], [0xaa, 1, 2, 3]);
    client.close();
  } finally {
    wss.dispose();
    await new Promise((r) => srv.close(r));
  }
});
