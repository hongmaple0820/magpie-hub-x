import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { orderCandidates } from "../src/index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRANSPORT_TS_PATH = join(HERE, "..", "..", "..", "apps", "mobile-uniappx", "utils", "transport.ts");
const DEFAULT_WEIXIN_RELAY = "wss://relay.scale-os.hongmaple.top/v1/link";

/**
 * Preprocess uni-app conditional directives (#ifdef / #ifndef MP-WEIXIN) in transport.ts
 * so tests execute the exact mobile routing implementation under both MP-WEIXIN and App/H5 builds.
 */
function preprocessConditional(src, isMpWeixin) {
  const lines = src.split(/\r?\n/);
  const out = [];
  const stack = [];
  const active = () => stack.every(Boolean);

  for (const line of lines) {
    const ifdef = /^\s*\/\/\s*#ifdef\s+([A-Z0-9_-]+)/.exec(line);
    if (ifdef) {
      stack.push(ifdef[1] === "MP-WEIXIN" ? isMpWeixin : false);
      continue;
    }
    const ifndef = /^\s*\/\/\s*#ifndef\s+([A-Z0-9_-]+)/.exec(line);
    if (ifndef) {
      stack.push(ifndef[1] === "MP-WEIXIN" ? !isMpWeixin : true);
      continue;
    }
    if (/^\s*\/\/\s*#endif\b/.test(line)) {
      stack.pop();
      continue;
    }
    if (active()) out.push(line);
  }
  return out.join("\n");
}

async function loadTransportModule({ isMpWeixin = true, wxEnvVersion = "release", wxThrows = false, initialStorage = {} } = {}) {
  const raw = readFileSync(TRANSPORT_TS_PATH, "utf8");
  const preprocessed = preprocessConditional(raw, isMpWeixin)
    .replace(
      /import\s+\{[\s\S]*?\}\s+from\s+['"]\.\/(?:hub-)?protocol['"]\s*/g,
      [
        "const getBool = (o, k) => (o && typeof o[k] === 'boolean' ? o[k] : null);",
        "const getNum = (o, k) => (o && typeof o[k] === 'number' ? o[k] : null);",
        "const getObj = (o, k) => (o && o[k] && typeof o[k] === 'object' ? o[k] : null);",
        "const getStr = (o, k) => (o && typeof o[k] === 'string' ? o[k] : null);",
      ].join("\n") + "\n",
    )
    .replace(/import\s+type\s+\{[\s\S]*?\}\s+from\s+['"]\.\/(?:hub-)?protocol(?:\.uts)?['"]\s*/g, "")
    .replace(
      /import\s+\{[\s\S]*?\}\s+from\s+['"]@\/uni_modules\/magpie-crypto-uts['"]\s*/g,
      [
        "const createEphemeralKey = () => 'eph';",
        "const deriveChannelFromHandshake = () => 'sess';",
        "const ensureClientIdentity = () => ({ deviceId: 'dev', staticPubB64: 'sp', ephPubB64: 'ep' });",
        "const openFrame = () => null;",
        "const sealFrame = (_s, p) => p;",
      ].join("\n") + "\n",
    );

  const jsCode = stripTypeScriptTypes(preprocessed, { mode: "strip" });
  const storage = new Map(Object.entries(initialStorage));
  let setStorageCalls = 0;

  const mockUni = {
    getStorageSync(key) {
      return storage.has(key) ? storage.get(key) : "";
    },
    setStorageSync(key, val) {
      setStorageCalls += 1;
      storage.set(key, val);
    },
    connectSocket() {
      throw new Error("connectSocket should not be invoked in selectEndpoints tests");
    },
  };

  const mockWx = wxEnvVersion === null
    ? undefined
    : {
        getAccountInfoSync() {
          if (wxThrows) throw new Error("wx.getAccountInfoSync unavailable");
          return { miniProgram: { envVersion: wxEnvVersion } };
        },
      };

  const prevUni = globalThis.uni;
  const prevWx = globalThis.wx;
  globalThis.uni = mockUni;
  if (mockWx === undefined) delete globalThis.wx;
  else globalThis.wx = mockWx;

  const dataUrl = `data:text/javascript;base64,${Buffer.from(`${jsCode}\n// nonce=${Math.random()}`, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);

  const restore = () => {
    if (prevUni === undefined) delete globalThis.uni;
    else globalThis.uni = prevUni;
    if (prevWx === undefined) delete globalThis.wx;
    else globalThis.wx = prevWx;
  };

  return {
    mod,
    storage,
    getSetStorageCalls: () => setStorageCalls,
    restore,
  };
}

function makeHost(candidates = []) {
  return {
    hostId: "host_test_1",
    hostName: "Test-PC",
    os: "win32",
    pubKey: "pub_test",
    fingerprint: "fp_test",
    candidates,
    online: false,
    activeTrack: "",
    latencyMs: 0,
    bootId: "",
    lastSeq: 0,
    pendingCount: 0,
    runningCount: 0,
  };
}

const DEV_ONLY_CANDIDATES = [
  "ws://127.0.0.1:4310/ws",
  "ws://192.168.1.8:4310/ws",
  "ws://100.82.139.92:4310/ws",
  "wss://desktop-d5nk6m1.tail151d81.ts.net:4310/ws",
  "wss://quick-demo.trycloudflare.com/ws",
];

const MIXED_WITH_COMPLIANT_WSS = [
  ...DEV_ONLY_CANDIDATES,
  "wss://relay.custom.example.com/v1/link",
  "wss://hub.custom.example.com/ws",
];

test("MP-WEIXIN develop mode: default OFF enforces wss:// relay, explicit ON enables ws:// LAN/Tailscale + loopback fallback", async () => {
  const ctx = await loadTransportModule({ isMpWeixin: true, wxEnvVersion: "develop" });
  try {
    const {
      HostConnection,
      isWeixinDevelopEnv,
      getWeixinLocalDevFallback,
      setWeixinLocalDevFallback,
    } = ctx.mod;

    assert.equal(isWeixinDevelopEnv(), true);
    assert.equal(getWeixinLocalDevFallback(), false, "local dev fallback must default to OFF");

    const conn = new HostConnection(makeHost(DEV_ONLY_CANDIDATES), null);

    // 1. Switch OFF: never emits ws:// even in develop mode
    const planOff = conn.selectEndpoints();
    assert.deepEqual(planOff.primary.map((c) => c.url), [DEFAULT_WEIXIN_RELAY]);
    assert.deepEqual(planOff.lastResort, []);

    // 2. Switch ON: allows local ws:// LAN > Tailscale > Tunnel in primary, loopback in lastResort
    assert.equal(setWeixinLocalDevFallback(true), true);
    assert.equal(getWeixinLocalDevFallback(), true);
    assert.equal(ctx.storage.get("magpie_mp_local_dev_fallback_v1"), "1");

    const planOn = conn.selectEndpoints();
    assert.deepEqual(
      planOn.primary.map((c) => c.url),
      [
        "ws://192.168.1.8:4310/ws",
        "ws://100.82.139.92:4310/ws",
        "wss://desktop-d5nk6m1.tail151d81.ts.net:4310/ws",
        "wss://quick-demo.trycloudflare.com/ws",
      ],
    );
    assert.deepEqual(planOn.lastResort.map((c) => c.url), ["ws://127.0.0.1:4310/ws"]);

    // 3. Loopback-only in develop + ON: promotes loopback to primary so devtools simulator works out-of-box
    const loopbackOnlyConn = new HostConnection(makeHost(["ws://127.0.0.1:4310/ws"]), null);
    const planLoopback = loopbackOnlyConn.selectEndpoints();
    assert.deepEqual(planLoopback.primary.map((c) => c.url), ["ws://127.0.0.1:4310/ws"]);
    assert.deepEqual(planLoopback.lastResort, []);

    // 4. Compliant wss:// present: even with develop switch ON, compliant wss:// wins exclusively (zero ws://)
    const compliantConn = new HostConnection(makeHost(MIXED_WITH_COMPLIANT_WSS), null);
    const planCompliant = compliantConn.selectEndpoints();
    assert.deepEqual(
      planCompliant.primary.map((c) => c.url),
      ["wss://hub.custom.example.com/ws", "wss://relay.custom.example.com/v1/link"],
    );
    assert.deepEqual(planCompliant.lastResort, []);

    // 5. Turning switch back OFF immediately restores strict wss:// relay fallback
    assert.equal(setWeixinLocalDevFallback(false), false);
    assert.equal(getWeixinLocalDevFallback(), false);
    const planReverted = conn.selectEndpoints();
    assert.deepEqual(planReverted.primary.map((c) => c.url), [DEFAULT_WEIXIN_RELAY]);
    assert.deepEqual(planReverted.lastResort, []);
  } finally {
    ctx.restore();
  }
});

test("MP-WEIXIN trial & release modes: strictly enforce compliant wss:// even if storage is pre-poisoned or toggled", async () => {
  for (const envVersion of ["trial", "release"]) {
    const ctx = await loadTransportModule({
      isMpWeixin: true,
      wxEnvVersion: envVersion,
      initialStorage: { magpie_mp_local_dev_fallback_v1: "1" },
    });
    try {
      const {
        HostConnection,
        isWeixinDevelopEnv,
        getWeixinLocalDevFallback,
        setWeixinLocalDevFallback,
      } = ctx.mod;

      assert.equal(isWeixinDevelopEnv(), false, `${envVersion} must never be treated as develop`);
      assert.equal(getWeixinLocalDevFallback(), false, `${envVersion} must ignore poisoned storage`);
      assert.equal(setWeixinLocalDevFallback(true), false, `${envVersion} must refuse enabling local fallback`);
      assert.equal(ctx.getSetStorageCalls(), 0, `${envVersion} must not mutate storage when refusing`);

      // Without compliant wss:// -> strictly falls back to DEFAULT_WEIXIN_RELAY (zero ws://, zero ts.net/trycloudflare)
      const wsOnlyConn = new HostConnection(makeHost(DEV_ONLY_CANDIDATES), null);
      const wsOnlyPlan = wsOnlyConn.selectEndpoints();
      assert.deepEqual(wsOnlyPlan.primary.map((c) => c.url), [DEFAULT_WEIXIN_RELAY]);
      assert.deepEqual(wsOnlyPlan.lastResort, []);
      assert.ok(wsOnlyPlan.primary.every((c) => c.url.startsWith("wss://")));

      // With compliant wss:// -> strictly selects only compliant wss:// endpoints
      const mixedConn = new HostConnection(makeHost(MIXED_WITH_COMPLIANT_WSS), null);
      const mixedPlan = mixedConn.selectEndpoints();
      assert.deepEqual(
        mixedPlan.primary.map((c) => c.url),
        ["wss://hub.custom.example.com/ws", "wss://relay.custom.example.com/v1/link"],
      );
      assert.deepEqual(mixedPlan.lastResort, []);
    } finally {
      ctx.restore();
    }
  }
});

test("MP-WEIXIN fail-closed safety when wx global is missing or getAccountInfoSync throws", async () => {
  for (const opts of [
    { isMpWeixin: true, wxEnvVersion: null, initialStorage: { magpie_mp_local_dev_fallback_v1: "1" } },
    { isMpWeixin: true, wxEnvVersion: "develop", wxThrows: true, initialStorage: { magpie_mp_local_dev_fallback_v1: "1" } },
  ]) {
    const ctx = await loadTransportModule(opts);
    try {
      const { HostConnection, isWeixinDevelopEnv, getWeixinLocalDevFallback } = ctx.mod;
      assert.equal(isWeixinDevelopEnv(), false);
      assert.equal(getWeixinLocalDevFallback(), false);
      const plan = new HostConnection(makeHost(DEV_ONLY_CANDIDATES), null).selectEndpoints();
      assert.deepEqual(plan.primary.map((c) => c.url), [DEFAULT_WEIXIN_RELAY]);
      assert.deepEqual(plan.lastResort, []);
    } finally {
      ctx.restore();
    }
  }
});

test("Non-MP-WEIXIN (App/H5) keeps full multi-track racing and disables MP develop helpers", async () => {
  const ctx = await loadTransportModule({ isMpWeixin: false, wxEnvVersion: "develop" });
  try {
    const { HostConnection, isWeixinDevelopEnv, getWeixinLocalDevFallback } = ctx.mod;
    assert.equal(isWeixinDevelopEnv(), false);
    assert.equal(getWeixinLocalDevFallback(), false);

    const plan = new HostConnection(makeHost(DEV_ONLY_CANDIDATES), null).selectEndpoints();
    assert.deepEqual(
      plan.primary.map((c) => c.track),
      ["lan", "tailscale", "tailscale", "tunnel"],
    );
    assert.deepEqual(plan.lastResort.map((c) => c.url), ["ws://127.0.0.1:4310/ws"]);
  } finally {
    ctx.restore();
  }
});

test("protocol orderCandidates aligns MP-WEIXIN develop opt-in vs trial/release strict wss:// boundary", () => {
  // 1. trial / release / default: non-compliant ws:// + ts.net + trycloudflare produce empty compliant list (caller uses wss relay)
  for (const mpEnvVersion of ["trial", "release"]) {
    const prodPlan = orderCandidates(DEV_ONLY_CANDIDATES, {
      platform: "mp-weixin",
      mpEnvVersion,
      allowWeixinLocalDevFallback: true,
    });
    assert.deepEqual(prodPlan.primary, [], `${mpEnvVersion} must never allow non-compliant candidates`);
    assert.deepEqual(prodPlan.lastResort, []);
  }

  // 2. develop with fallback OFF: still strictly blocks non-compliant ws://
  const devOff = orderCandidates(DEV_ONLY_CANDIDATES, {
    platform: "mp-weixin",
    mpEnvVersion: "develop",
    allowWeixinLocalDevFallback: false,
  });
  assert.deepEqual(devOff.primary, []);
  assert.deepEqual(devOff.lastResort, []);

  // 3. develop with fallback ON and no compliant wss://: allows LAN/Tailscale/Tunnel in primary & loopback in lastResort
  const devOn = orderCandidates(DEV_ONLY_CANDIDATES, {
    platform: "mp-weixin",
    mpEnvVersion: "develop",
    allowWeixinLocalDevFallback: true,
  });
  assert.deepEqual(
    devOn.primary.map((c) => c.url),
    [
      "ws://192.168.1.8:4310/ws",
      "ws://100.82.139.92:4310/ws",
      "wss://desktop-d5nk6m1.tail151d81.ts.net:4310/ws",
      "wss://quick-demo.trycloudflare.com/ws",
    ],
  );
  assert.deepEqual(devOn.lastResort.map((c) => c.url), ["ws://127.0.0.1:4310/ws"]);

  // 4. develop with fallback ON + compliant wss:// present: compliant wss:// strictly wins without leaking ws://
  const devCompliant = orderCandidates(MIXED_WITH_COMPLIANT_WSS, {
    platform: "mp-weixin",
    mpEnvVersion: "develop",
    allowWeixinLocalDevFallback: true,
  });
  assert.deepEqual(
    devCompliant.primary.map((c) => c.url),
    ["wss://hub.custom.example.com/ws", "wss://relay.custom.example.com/v1/link"],
  );
  assert.deepEqual(devCompliant.lastResort, []);
});
