// 跨平台 uni-app x CLI 启动桥：
//   1) 读取 manifest.json['uni-app-x'] 提前注入蒸汽模式（UNI_APP_X_VAPOR）与样式隔离 2.0（UNI_APP_STYLE_ISOLATION_VERSION）；
//      注意：@dcloudio/uni-cli-shared 的 normalizeUniAppXVaporEnv 会在加载阶段早于 manifest 读取执行，
//      且对 mp-* 小程序端自动保持非 DOM2 渲染并保留样式隔离 2.0；
//   2) 同时保持 HBuilderX 根目录结构与标准 CLI 构建兼容；
//   3) 微信小程序编译产物（dist/build/mp-weixin 或 dist/dev/mp-weixin）自动将内部
//      project.config.json 的 miniprogramRoot 修正为 "./"，让直接导入产物目录也能一步打开。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UNI_BIN = join(APP_DIR, "node_modules", "@dcloudio", "vite-plugin-uni", "bin", "uni.js");

function readUniAppXManifestConfig() {
  const manifestPath = join(APP_DIR, "manifest.json");
  if (!existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    return parsed?.["uni-app-x"] && typeof parsed["uni-app-x"] === "object" ? parsed["uni-app-x"] : {};
  } catch {
    return {};
  }
}

function patchWeixinDistProjectConfig(distDir) {
  if (!existsSync(distDir)) return false;
  const distCfgPath = join(distDir, "project.config.json");
  const rootCfgPath = join(APP_DIR, "project.config.json");
  const sourcePath = existsSync(distCfgPath) ? distCfgPath : (existsSync(rootCfgPath) ? rootCfgPath : null);
  if (!sourcePath) return false;
  try {
    const raw = JSON.parse(readFileSync(sourcePath, "utf8"));
    raw.miniprogramRoot = "./";
    writeFileSync(distCfgPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
    return true;
  } catch (err) {
    console.warn(`[uni-run] 修正 ${distCfgPath} 失败：${err?.message ?? err}`);
    return false;
  }
}

const args = process.argv.slice(2);
const isMpWeixin = args.includes("mp-weixin");
const isBuild = args[0] === "build";
const uniAppXCfg = readUniAppXManifestConfig();

const nextEnv = {
  ...process.env,
  UNI_INPUT_DIR: process.env.UNI_INPUT_DIR || APP_DIR,
  VITE_ROOT_DIR: process.env.VITE_ROOT_DIR || APP_DIR,
  UNI_APP_X: process.env.UNI_APP_X || "true",
};

if (uniAppXCfg.vapor === true && process.env.UNI_APP_X_VAPOR === undefined) {
  nextEnv.UNI_APP_X_VAPOR = "true";
}
if (String(uniAppXCfg.styleIsolationVersion ?? "") === "2" && process.env.UNI_APP_STYLE_ISOLATION_VERSION === undefined) {
  nextEnv.UNI_APP_STYLE_ISOLATION_VERSION = "2";
}

const res = spawnSync(process.execPath, [UNI_BIN, ...args], {
  cwd: APP_DIR,
  stdio: "inherit",
  env: nextEnv,
});

if ((res.status ?? 1) === 0 && isMpWeixin) {
  const modeDir = isBuild ? "build" : "dev";
  const targetDir = join(APP_DIR, "dist", modeDir, "mp-weixin");
  if (patchWeixinDistProjectConfig(targetDir)) {
    console.log(`[uni-run] Patched dist/${modeDir}/mp-weixin/project.config.json (miniprogramRoot="./")`);
  }
}

process.exit(res.status ?? 1);
