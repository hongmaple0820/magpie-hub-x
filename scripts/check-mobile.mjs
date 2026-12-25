import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_DIR = join(ROOT, "apps", "mobile-uniappx");
const HUB_SERVER_PATH = join(ROOT, "services", "magpie-hubd", "src", "hub-server.mjs");

const PLUGINS = [
  "magpie-crypto-uts",
  "magpie-island-uts",
  "magpie-pet-uts",
  "magpie-push-uts",
  "magpie-voice-uts",
  "magpie-wearable-uts",
];
const PLATFORMS = ["app-android", "app-ios", "app-harmony", "mp-weixin", "web"];
const REQUIRED_CLI_FILES = [
  "package.json",
  "vite.config.ts",
  "tsconfig.json",
  "env.d.ts",
  "index.html",
  "project.config.json",
  "manifest.json",
  "pages.json",
  "main.ts",
  "stores/hub.ts",
  "utils/hub-protocol.ts",
  "utils/protocol.uts",
  "utils/transport.ts",
  "utils/layout.ts",
  "utils/agents.ts",
  "static/logo.png",
];
const FORBIDDEN_LEGACY_UTS_FILES = [
  "main.uts",
  "stores/hub.uts",
  "utils/agents.uts",
  "utils/layout.uts",
  "utils/transport.uts",
];
const TABBAR_ICONS = [
  "cockpit",
  "collab",
  "sessions",
  "compute",
  "profile",
];

function walkFiles(dir, exts) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === "unpackage") continue;
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => ent.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const errors = [];

// 0. Check uni-app x Vapor + Style Isolation 2.0 engineering files & TabBar PNG assets
for (const rel of REQUIRED_CLI_FILES) {
  if (!existsSync(join(MOBILE_DIR, rel))) {
    errors.push(`Missing uni-app x project file: apps/mobile-uniappx/${rel}`);
  }
}
for (const rel of FORBIDDEN_LEGACY_UTS_FILES) {
  if (existsSync(join(MOBILE_DIR, rel))) {
    errors.push(`Stale legacy business UTS file should be removed after Vapor TS migration: apps/mobile-uniappx/${rel}`);
  }
}
const manifestPath = join(MOBILE_DIR, "manifest.json");
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const ux = manifest?.["uni-app-x"];
  if (ux?.vapor !== true) {
    errors.push(`manifest.json missing uni-app-x.vapor: true`);
  }
  if (ux?.["vapor-default-script-lang"] !== "ts") {
    errors.push(`manifest.json missing uni-app-x.vapor-default-script-lang: "ts"`);
  }
  if (String(ux?.styleIsolationVersion ?? "") !== "2") {
    errors.push(`manifest.json missing uni-app-x.styleIsolationVersion: "2"`);
  }
  const androidCfg = manifest?.["app-android"]?.distribute;
  const legacyAndroidCfg = manifest?.app?.distribute?.android;
  for (const [label, cfg] of [["app-android.distribute", androidCfg], ["app.distribute.android", legacyAndroidCfg]]) {
    if (!cfg || Number(cfg.minSdkVersion) < 28) {
      errors.push(`manifest.json ${label}.minSdkVersion must be >= 28 (required by ChaCha20-Poly1305)`);
    }
    if (cfg?.usesCleartextTraffic !== true) {
      errors.push(`manifest.json ${label}.usesCleartextTraffic must be true (required for LAN/Tailscale ws://)`);
    }
    const perms = Array.isArray(cfg?.permissions) ? cfg.permissions.join("\n") : "";
    for (const perm of ["SYSTEM_ALERT_WINDOW", "POST_NOTIFICATIONS", "RECORD_AUDIO", "CAMERA", "USE_BIOMETRIC"]) {
      if (!perms.includes(`android.permission.${perm}`)) {
        errors.push(`manifest.json ${label}.permissions missing android.permission.${perm}`);
      }
    }
  }
  for (const dpi of ["hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
    const iconRel = androidCfg?.icons?.[dpi];
    if (!iconRel || !existsSync(join(MOBILE_DIR, iconRel))) {
      errors.push(`Missing Android ${dpi} icon referenced by manifest.json: ${iconRel || "(unset)"}`);
    }
  }
}
if (!existsSync(join(MOBILE_DIR, "androidPrivacy.json"))) {
  errors.push("Missing Android privacy prompt config: apps/mobile-uniappx/androidPrivacy.json");
}
for (const icon of TABBAR_ICONS) {
  for (const suffix of ["", "-active"]) {
    const iconRel = `static/tabbar/${icon}${suffix}.png`;
    if (!existsSync(join(MOBILE_DIR, iconRel))) {
      errors.push(`Missing TabBar icon: apps/mobile-uniappx/${iconRel}`);
    }
  }
}

// 1. Check all 6 UTS plugins structure & manifests
for (const plugin of PLUGINS) {
  const pDir = join(MOBILE_DIR, "uni_modules", plugin);
  const pkgPath = join(pDir, "package.json");
  if (!existsSync(pkgPath)) {
    errors.push(`Missing package.json: ${plugin}`);
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg?.uni_modules?.is_uniappx !== true) {
      errors.push(`${plugin}/package.json missing uni_modules.is_uniappx: true`);
    }
  }
  const ifacePath = join(pDir, "utssdk", "interface.uts");
  if (!existsSync(ifacePath)) errors.push(`Missing utssdk/interface.uts: ${plugin}`);
  for (const plat of PLATFORMS) {
    const platFile = join(pDir, "utssdk", plat, "index.uts");
    if (!existsSync(platFile)) {
      errors.push(`Missing platform implementation: ${plugin}/utssdk/${plat}/index.uts`);
    }
  }
  const androidConfigPath = join(pDir, "utssdk", "app-android", "config.json");
  if (!existsSync(androidConfigPath)) {
    errors.push(`Missing Android UTS config.json: ${plugin}/utssdk/app-android/config.json`);
  } else {
    const acfg = JSON.parse(readFileSync(androidConfigPath, "utf8"));
    const minReq = plugin === "magpie-crypto-uts" ? 28 : 26;
    if (Number(acfg?.minSdkVersion) < minReq) {
      errors.push(`${plugin}/utssdk/app-android/config.json minSdkVersion must be >= ${minReq}`);
    }
  }
  const androidManifestPath = join(pDir, "utssdk", "app-android", "AndroidManifest.xml");
  if (!existsSync(androidManifestPath)) {
    errors.push(`Missing Android UTS AndroidManifest.xml: ${plugin}/utssdk/app-android/AndroidManifest.xml`);
  } else {
    const xml = readFileSync(androidManifestPath, "utf8");
    if (!xml.includes("<manifest")) {
      errors.push(`Invalid AndroidManifest.xml in ${plugin}`);
    }
    if (plugin === "magpie-voice-uts" && !xml.includes("android.intent.action.TTS_SERVICE")) {
      errors.push("magpie-voice-uts AndroidManifest.xml must declare TTS_SERVICE <queries> for Android 11+");
    }
    if (plugin === "magpie-pet-uts" && !xml.includes("android.permission.SYSTEM_ALERT_WINDOW")) {
      errors.push("magpie-pet-uts AndroidManifest.xml must declare SYSTEM_ALERT_WINDOW");
    }
  }
}

// 2. Verify magpie-crypto-uts has NO plaintext stubs on any platform
for (const plat of PLATFORMS) {
  const f = join(MOBILE_DIR, "uni_modules", "magpie-crypto-uts", "utssdk", plat, "index.uts");
  if (existsSync(f)) {
    const src = readFileSync(f, "utf8");
    if (/return\s+plaintext\b/.test(src) || /return\s+wireText\b/.test(src)) {
      errors.push(`Plaintext stub detected in magpie-crypto-uts/${plat}`);
    }
    if (!src.includes("sealFrame") || !src.includes("openFrame") || !src.includes("createEphemeralKey")) {
      errors.push(`Incomplete E2EE API in magpie-crypto-uts/${plat}`);
    }
  }
}

// 3. Verify high-risk fences & Android runtime permission hooks on pet / push / wearable native implementations
for (const plat of PLATFORMS) {
  const pushFile = join(MOBILE_DIR, "uni_modules", "magpie-push-uts", "utssdk", plat, "index.uts");
  if (existsSync(pushFile)) {
    const src = readFileSync(pushFile, "utf8");
    if (!/rank\s*>=?\s*2|rank\s*===\s*0|rank\s*==\s*0/.test(src)) {
      errors.push(`Missing rank safety fence in magpie-push-uts/${plat}`);
    }
    if (plat === "app-android") {
      for (const token of ["POST_NOTIFICATIONS", "requestSystemPermission", "ACTION_APP_NOTIFICATION_SETTINGS"]) {
        if (!src.includes(token)) {
          errors.push(`Missing Android runtime notification permission flow (${token}) in magpie-push-uts/app-android`);
        }
      }
    }
  }
  const petFile = join(MOBILE_DIR, "uni_modules", "magpie-pet-uts", "utssdk", plat, "index.uts");
  if (plat === "app-android" && existsSync(petFile)) {
    const src = readFileSync(petFile, "utf8");
    for (const token of ["canDrawOverlays", "ACTION_MANAGE_OVERLAY_PERMISSION", "onAppActivityResult"]) {
      if (!src.includes(token)) {
        errors.push(`Missing Android overlay settings redirect (${token}) in magpie-pet-uts/app-android`);
      }
    }
  }
  const voiceFile = join(MOBILE_DIR, "uni_modules", "magpie-voice-uts", "utssdk", plat, "index.uts");
  if (plat === "app-android" && existsSync(voiceFile)) {
    const src = readFileSync(voiceFile, "utf8");
    for (const token of ["RECORD_AUDIO", "requestSystemPermission", "ACTION_APPLICATION_DETAILS_SETTINGS"]) {
      if (!src.includes(token)) {
        errors.push(`Missing Android runtime microphone permission flow (${token}) in magpie-voice-uts/app-android`);
      }
    }
  }
  const wearFile = join(MOBILE_DIR, "uni_modules", "magpie-wearable-uts", "utssdk", plat, "index.uts");
  if (existsSync(wearFile)) {
    const src = readFileSync(wearFile, "utf8");
    if (!src.includes("256") || !/rk\s*>=\s*2/.test(src)) {
      errors.push(`Missing <=256B or rk>=2 safety fence in magpie-wearable-uts/${plat}`);
    }
  }
}

// 4. Verify zero direct utssdk/interface.uts imports outside uni_modules, valid relative paths, safe-area & onLoad hygiene, and 100% RPC method coverage
const hubServerSrc = readFileSync(HUB_SERVER_PATH, "utf8");
const serverRpcMethods = new Set();
for (const m of hubServerSrc.matchAll(/case\s+"([a-z0-9_.]+)"\s*:/g)) {
  serverRpcMethods.add(m[1]);
}

const appFiles = walkFiles(MOBILE_DIR, [".uvue", ".ts", ".uts"]);
const mobileRpcCalls = new Set();
for (const file of appFiles) {
  const rel = relative(MOBILE_DIR, file).replace(/\\/g, "/");
  if (rel === "vite.config.ts" || rel === "env.d.ts") continue;
  const src = readFileSync(file, "utf8");
  if (!rel.startsWith("uni_modules/") && /utssdk\/interface\.uts/.test(src)) {
    errors.push(`Direct utssdk/interface.uts import in ${rel} (must import @/uni_modules/<plugin>)`);
  }
  if (!rel.startsWith("uni_modules/") && rel.endsWith(".uvue") && /<script\b[^>]*\blang=["']uts["']/.test(src)) {
    errors.push(`Legacy lang="uts" in Vapor business SFC ${rel} (must use lang="ts")`);
  }
  if (/^uni_modules\/[^/]+\/utssdk\/[^/]+\/index\.uts$/.test(rel) && /['"]\.\.\/\.\.\/\.\.\/utils\/protocol\.uts['"]/.test(src)) {
    errors.push(`Broken 3-level protocol import in ${rel} (must use ../../../../utils/protocol.uts)`);
  }
  if (rel.startsWith("pages/") && /\bonLoad\s*\(/.test(src) && !/import\s*\{[^}]*\bonLoad\b[^}]*\}\s*from\s*['"]@dcloudio\/uni-app['"]/.test(src)) {
    errors.push(`Missing onLoad import from '@dcloudio/uni-app' in ${rel}`);
  }
  if (rel.startsWith("pages/") && /padding-top:\s*44px/.test(src)) {
    errors.push(`Hardcoded padding-top: 44px in ${rel} (must use safeTopPx from utils/layout.ts)`);
  }
  for (const m of src.matchAll(/\.rpc\(\s*['"]([a-z0-9_.]+)['"]/g)) {
    mobileRpcCalls.add(m[1]);
    if (!serverRpcMethods.has(m[1])) {
      errors.push(`Mobile calls unknown RPC "${m[1]}" in ${rel} (not found in hub-server.mjs)`);
    }
  }
}

assert.ok(mobileRpcCalls.size >= 15, `Expected >= 15 RPC calls in mobile app, found ${mobileRpcCalls.size}`);

// 5. Verify Xiaomi Vela Tier-2 wearable protocol fence
const velaProto = join(ROOT, "apps", "wearable-vela", "common", "wrist-protocol.js");
if (!existsSync(velaProto)) {
  errors.push("Missing Xiaomi Vela wrist protocol: apps/wearable-vela/common/wrist-protocol.js");
} else {
  const vSrc = readFileSync(velaProto, "utf8");
  if (!vSrc.includes("256") || !/rk\s*>=\s*2/.test(vSrc)) {
    errors.push("Missing <=256B or rk>=2 safety fence in wearable-vela/common/wrist-protocol.js");
  }
}

// 6. Verify MP-WEIXIN local dev fallback is strictly gated by develop envVersion + explicit opt-in,
//    and dist/build/mp-weixin/project.config.json uses miniprogramRoot "./" when present
const transportPath = join(MOBILE_DIR, "utils", "transport.ts");
if (existsSync(transportPath)) {
  const tSrc = readFileSync(transportPath, "utf8");
  if (!/envVersion\s*===\s*['"]develop['"]/.test(tSrc) || !tSrc.includes("getWeixinLocalDevFallback")) {
    errors.push("MP-WEIXIN local dev fallback in utils/transport.ts must be gated by envVersion==='develop' and explicit opt-in");
  }
}
const distMpCfgPath = join(MOBILE_DIR, "dist", "build", "mp-weixin", "project.config.json");
if (existsSync(distMpCfgPath)) {
  const distCfg = JSON.parse(readFileSync(distMpCfgPath, "utf8"));
  if (distCfg.miniprogramRoot !== "./") {
    errors.push(`dist/build/mp-weixin/project.config.json miniprogramRoot must be "./", got ${JSON.stringify(distCfg.miniprogramRoot)}`);
  }
}

if (errors.length > 0) {
  console.error("Mobile contract check FAILED:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(
  `[check:mobile] OK — ${PLUGINS.length} UTS plugins x ${PLATFORMS.length} platforms verified, ` +
  `${mobileRpcCalls.size} mobile RPC calls matched 100% against hub-server.mjs (${appFiles.length} files scanned).`,
);
