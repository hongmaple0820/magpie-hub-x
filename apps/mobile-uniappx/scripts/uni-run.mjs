// 跨平台 uni-app x CLI 启动桥：
//   1) 同时保持 HBuilderX 根目录结构与标准 CLI 构建兼容；
//   2) 微信小程序编译产物（dist/build/mp-weixin 或 dist/dev/mp-weixin）自动将内部
//      project.config.json 的 miniprogramRoot 修正为 "./"，让直接导入产物目录也能一步打开。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UNI_BIN = join(APP_DIR, "node_modules", "@dcloudio", "vite-plugin-uni", "bin", "uni.js");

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

const res = spawnSync(process.execPath, [UNI_BIN, ...args], {
  cwd: APP_DIR,
  stdio: "inherit",
  env: {
    ...process.env,
    UNI_INPUT_DIR: process.env.UNI_INPUT_DIR || APP_DIR,
    VITE_ROOT_DIR: process.env.VITE_ROOT_DIR || APP_DIR,
    UNI_APP_X: process.env.UNI_APP_X || "true",
  },
});

if ((res.status ?? 1) === 0 && isMpWeixin) {
  const modeDir = isBuild ? "build" : "dev";
  const targetDir = join(APP_DIR, "dist", modeDir, "mp-weixin");
  if (patchWeixinDistProjectConfig(targetDir)) {
    console.log(`[uni-run] Patched dist/${modeDir}/mp-weixin/project.config.json (miniprogramRoot="./")`);
  }
}

process.exit(res.status ?? 1);
