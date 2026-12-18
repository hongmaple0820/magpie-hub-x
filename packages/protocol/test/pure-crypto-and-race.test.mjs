import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  PureSealedChannel,
  SealedChannel,
  base64UrlToBytes,
  bytesToBase64Url,
  classifyCandidate,
  computeDH,
  pureDeriveSessionKeys,
  deriveSessionKeys,
  generateX25519KeyPair,
  orderCandidates,
  pureComputeDH,
  pureSha256,
  pureX25519,
  pureX25519PublicFromPrivate,
  raceCandidates,
} from "../src/index.mjs";

function hexToBytes(hex) {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

test("Pure X25519 matches RFC 7748 Section 6.1 test vector exactly", () => {
  const alicePriv = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const alicePubExpected = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
  const bobPriv = hexToBytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");
  const bobPubExpected = "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";
  const sharedExpected = "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742";

  const alicePub = pureX25519PublicFromPrivate(alicePriv);
  const bobPub = pureX25519PublicFromPrivate(bobPriv);
  assert.equal(Buffer.from(alicePub).toString("hex"), alicePubExpected);
  assert.equal(Buffer.from(bobPub).toString("hex"), bobPubExpected);

  const s1 = pureX25519(alicePriv, bobPub);
  const s2 = pureX25519(bobPriv, alicePub);
  assert.equal(Buffer.from(s1).toString("hex"), sharedExpected);
  assert.equal(Buffer.from(s2).toString("hex"), sharedExpected);
});

test("Pure SHA-256 matches node:crypto", () => {
  for (const text of ["", "abc", "magpie-hub-e2ee-v1|你好世界", "x".repeat(512)]) {
    const expected = crypto.createHash("sha256").update(text, "utf8").digest("hex");
    const got = Buffer.from(pureSha256(Buffer.from(text, "utf8"))).toString("hex");
    assert.equal(got, expected);
  }
});

test("PureSealedChannel interoperates bidirectionally with Node SealedChannel (allowCompress: false)", () => {
  const hostStatic = generateX25519KeyPair();
  const hostEph = generateX25519KeyPair();

  // Client generates keys purely without node:crypto key objects
  const clientStaticPriv = new Uint8Array(crypto.randomBytes(32));
  const clientEphPriv = new Uint8Array(crypto.randomBytes(32));
  const clientStaticPubB64 = bytesToBase64Url(pureX25519PublicFromPrivate(clientStaticPriv));
  const clientEphPubB64 = bytesToBase64Url(pureX25519PublicFromPrivate(clientEphPriv));
  const clientStaticPrivB64 = bytesToBase64Url(clientStaticPriv);
  const clientEphPrivB64 = bytesToBase64Url(clientEphPriv);

  const hostKeys = deriveSessionKeys({
    clientStaticPubB64,
    clientEphemeralPubB64: clientEphPubB64,
    hostStaticPubB64: hostStatic.publicKeyB64,
    hostEphemeralPubB64: hostEph.publicKeyB64,
    dh1: computeDH(hostStatic.privateKeyB64, clientEphPubB64),
    dh2: computeDH(hostStatic.privateKeyB64, clientStaticPubB64),
    dh3: computeDH(hostEph.privateKeyB64, clientEphPubB64),
  });

  const clientKeys = pureDeriveSessionKeys({
    clientStaticPubB64,
    clientEphemeralPubB64: clientEphPubB64,
    hostStaticPubB64: hostStatic.publicKeyB64,
    hostEphemeralPubB64: hostEph.publicKeyB64,
    dh1: pureComputeDH(clientEphPrivB64, hostStatic.publicKeyB64),
    dh2: pureComputeDH(clientStaticPrivB64, hostStatic.publicKeyB64),
    dh3: pureComputeDH(clientEphPrivB64, hostEph.publicKeyB64),
  });

  assert.equal(clientKeys.transcriptHash, hostKeys.transcriptHash);

  const hostChan = new SealedChannel({ role: "host", ...hostKeys, allowCompress: false });
  const pureClientChan = new PureSealedChannel({ role: "client", ...clientKeys });

  // Multiple payloads across 16-byte boundaries & > 1KB uncompressible framing
  const messages = [
    { type: "rpc.req", id: 1, method: "hello" },
    { type: "rpc.req", id: 2, text: "中文字符与 emoji 🚀", padding: "A".repeat(2048) },
    { type: "rpc.req", id: 3, empty: "" },
  ];

  for (const m of messages) {
    const sealedFromClient = pureClientChan.sealText(m);
    assert.deepEqual(hostChan.openJson(sealedFromClient), m);

    const reply = { type: "rpc.res", id: m.id, ok: true, echo: m };
    const sealedFromHost = hostChan.sealText(reply);
    assert.deepEqual(pureClientChan.openJson(sealedFromHost), reply);
  }

  // Tamper check
  const goodFrame = base64UrlToBytes(hostChan.sealText({ ok: true }));
  goodFrame[goodFrame.length - 1] ^= 0xff;
  assert.throws(() => pureClientChan.openJson(bytesToBase64Url(goodFrame)), /authentication failed/i);
});

test("Candidate classification, WeChat Mini-Program filtering, and Orca-style concurrent racing", async () => {
  assert.equal(classifyCandidate("ws://192.168.1.6:4310/ws").track, "lan");
  assert.equal(classifyCandidate("ws://100.82.139.92:4310/ws").track, "tailscale");
  assert.equal(classifyCandidate("wss://desktop-d5nk6m1.tail151d81.ts.net:4310/ws").track, "tailscale");
  assert.equal(classifyCandidate("wss://hub.example.com/ws").track, "tunnel");
  assert.equal(classifyCandidate("wss://relay.scale-os.hongmaple.top/v1/link").track, "relay");
  assert.equal(classifyCandidate("ws://127.0.0.1:4310/ws").track, "loopback");

  const mixed = [
    "ws://127.0.0.1:4310/ws",
    "wss://relay.scale-os.hongmaple.top/v1/link",
    "wss://desktop-d5nk6m1.tail151d81.ts.net:4310/ws",
    "ws://192.168.1.6:4310/ws",
    "wss://random-sub.trycloudflare.com/ws",
  ];

  const appPlan = orderCandidates(mixed, { platform: "app" });
  assert.deepEqual(
    appPlan.primary.map((c) => c.track),
    ["lan", "tailscale", "tunnel", "relay"],
  );
  assert.equal(appPlan.lastResort.length, 1);
  assert.equal(appPlan.lastResort[0].track, "loopback");

  const wxPlan = orderCandidates(mixed, { platform: "mp-weixin" });
  assert.deepEqual(wxPlan.primary.map((c) => c.url), ["wss://relay.scale-os.hongmaple.top/v1/link"]);

  // Tie-break: relay resolves synchronously, lan also resolves synchronously -> lan wins & relay closes
  const closedTracks = [];
  const winner = await raceCandidates(mixed, async (cand) => {
    if (cand.track === "tailscale" || cand.track === "tunnel") {
      throw new Error("unreachable");
    }
    return {
      track: cand.track,
      close() {
        closedTracks.push(cand.track);
      },
    };
  });
  assert.equal(winner.candidate.track, "lan");
  assert.deepEqual(closedTracks, ["relay"]);

  // Fallback to relay if lan fails, and fatal auth errors propagate instead of generic failure
  const winnerRelay = await raceCandidates(mixed, async (cand) => {
    if (cand.track !== "relay") throw new Error("timeout");
    return { track: cand.track, close() {} };
  });
  assert.equal(winnerRelay.candidate.track, "relay");

  await assert.rejects(
    () =>
      raceCandidates(
        ["ws://192.168.1.6:4310/ws", "wss://relay.scale-os.hongmaple.top/v1/link"],
        async (cand) => {
          if (cand.track === "lan") {
            throw Object.assign(new Error("Invalid OTP"), { code: "OTP_INVALID" });
          }
          throw new Error("offline");
        },
        { isFatalAuthError: (e) => e.code === "OTP_INVALID" },
      ),
    (err) => err.code === "OTP_INVALID",
  );
});
