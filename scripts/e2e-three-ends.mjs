// 三端（magpie-hubd + PC magpie-hud WebApp + H5 dist/build/h5）无头 Edge/Chrome 真实 E2EE 端到端验收脚本
// 用法：node scripts/e2e-three-ends.mjs [--json]
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST = "127.0.0.1";
const PROTO = "http://";
const JSON_MODE = process.argv.includes("--json");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUBX_ROOT = path.resolve(HERE, "..");
const PACK_ROOT = process.env.MAGPIE_PLUGIN_PACK_DIR
  ? path.resolve(process.env.MAGPIE_PLUGIN_PACK_DIR)
  : path.resolve(HUBX_ROOT, "..", "magpie-plugin-pack");
const H5_DIST = path.join(HUBX_ROOT, "apps", "mobile-uniappx", "dist", "build", "h5");
const HUD_LIB = path.join(PACK_ROOT, "plugins", "magpie-hud", "lib");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveBrowserCandidates() {
  const linuxCandidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
  ];
  const desktopCandidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Bin", "chrome.exe")
      : null,
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  const raw = [
    process.env.MAGPIE_E2E_BROWSER,
    ...(process.platform === "linux" ? linuxCandidates : [...desktopCandidates, ...linuxCandidates]),
  ].filter(Boolean);

  const seen = new Set();
  const found = [];
  for (const bin of raw) {
    if (!fs.existsSync(bin)) continue;
    let key = bin;
    try {
      key = fs.realpathSync(bin);
    } catch {}
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(bin);
  }
  if (found.length === 0) {
    throw new Error(
      "未找到可用的 Edge/Chrome 浏览器，请安装 Microsoft Edge / Chrome 或通过 MAGPIE_E2E_BROWSER 指定可执行文件路径。",
    );
  }
  return found;
}

async function launchHeadlessBrowser(candidates, baseProfileDir) {
  const attempts = [];
  const waitMs = process.platform === "linux" || process.env.CI === "true" ? 20_000 : 12_000;

  for (let idx = 0; idx < candidates.length; idx++) {
    const browserBin = candidates[idx];
    const debugPort = await getFreePort();
    const profileDir = path.join(baseProfileDir, `profile-${idx}`);
    fs.mkdirSync(profileDir, { recursive: true });

    const browserArgs = [
      "--headless=new",
      `--remote-debugging-address=${HOST}`,
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-gpu-vsync",
      "--disable-software-rasterizer",
      "--disable-extensions",
      "--disable-sync",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--metrics-recording-only",
      "--password-store=basic",
      "--use-mock-keychain",
      "--disable-ipc-flooding-protection",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
      "--mute-audio",
      "--no-proxy-server",
      "--window-size=1280,800",
    ];
    if (process.platform === "linux" || process.env.CI === "true") {
      browserArgs.push("--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage");
    }
    browserArgs.push("about:blank");

    let outputTail = "";
    const appendLog = (chunk) => {
      outputTail = (outputTail + String(chunk)).slice(-2000);
    };
    let exitInfo = null;
    let spawnErr = null;
    const browserProc = spawn(browserBin, browserArgs, { stdio: ["ignore", "pipe", "pipe"] });
    browserProc.stdout?.on("data", appendLog);
    browserProc.stderr?.on("data", appendLog);
    browserProc.on("error", (err) => {
      spawnErr = err;
    });
    browserProc.on("exit", (code, signal) => {
      exitInfo = { code, signal };
    });

    const deadline = Date.now() + waitMs;
    let browserVersion = null;
    while (Date.now() < deadline) {
      if (spawnErr || exitInfo) break;
      try {
        const res = await fetch(`${PROTO}${HOST}:${debugPort}/json/version`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const v = await res.json();
          browserVersion = v.Browser || "Headless Browser";
          break;
        }
      } catch {}
      await sleep(200);
    }

    if (browserVersion) {
      return { browserBin, browserProc, debugPort, browserVersion };
    }

    try {
      browserProc.kill("SIGKILL");
    } catch {}
    attempts.push({
      browserBin,
      debugPort,
      spawnErr: spawnErr ? String(spawnErr.message || spawnErr) : null,
      exitInfo,
      stderr: outputTail.replace(/\s+/g, " ").trim().slice(-400),
    });
  }

  throw new Error(
    `Headless browser CDP failed to become ready across ${attempts.length} candidate(s): ${JSON.stringify(attempts)}`,
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, HOST, () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

async function startStaticH5(rootDir) {
  const reqs = [];
  const server = http.createServer((req, res) => {
    const rawUrl = req.url || "/";
    const clean = decodeURIComponent(rawUrl.split("?")[0]);
    let fp = path.join(rootDir, clean === "/" ? "index.html" : clean);
    if (!fp.startsWith(rootDir)) {
      res.writeHead(403);
      return res.end();
    }
    if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) {
      fp = path.join(fp, "index.html");
    }
    if (!fs.existsSync(fp)) {
      const ext = path.extname(clean);
      if (ext && ext !== ".html") {
        reqs.push({ url: rawUrl, status: 404 });
        res.writeHead(404);
        return res.end("Not Found");
      }
      fp = path.join(rootDir, "index.html");
    }
    const ext = path.extname(fp).toLowerCase();
    reqs.push({ url: rawUrl, status: 200 });
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(fp).pipe(res);
  });
  await new Promise((r) => server.listen(0, HOST, r));
  return { server, port: server.address().port, reqs };
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), 10000);
      this.ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
      this.ws.addEventListener("error", (err) => {
        clearTimeout(t);
        reject(err?.error || new Error("CDP WebSocket error"));
      }, { once: true });
    });
    this.ws.addEventListener("close", () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP WebSocket closed unexpectedly"));
      }
      this.pending.clear();
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function openBrowserTab(debugPort, width, height, mobile) {
  const newTarget = await (
    await fetch(`${PROTO}${HOST}:${debugPort}/json/new?about:blank`, { method: "PUT" })
  ).json();
  const cdp = new CDPClient(newTarget.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Page.bringToFront");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: mobile ? 3 : 1,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
  if (mobile) {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  }
  await cdp.send("Page.bringToFront");

  const diag = { consoleErrors: [], exceptions: [], httpErrors: [], netFailures: [] };
  cdp.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error" || p.type === "assert") {
      const text = (p.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
        .join(" ");
      diag.consoleErrors.push(text);
    }
  });
  cdp.on("Runtime.exceptionThrown", (p) => {
    diag.exceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "exception");
  });
  cdp.on("Network.responseReceived", (p) => {
    if (p.response && p.response.status >= 400) {
      diag.httpErrors.push({ url: p.response.url, status: p.response.status });
    }
  });
  cdp.on("Network.loadingFailed", (p) => {
    if (!p.canceled) diag.netFailures.push({ errorText: p.errorText, type: p.type });
  });

  const evalJS = async (expr) => {
    const r = await cdp.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error("EvalError: " + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };

  let cdpInputDegraded = false;
  const domClickAt = async (x, y) => {
    await evalJS(`(() => {
      const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
      if (!el) return false;
      const base = { bubbles: true, cancelable: true, view: window, clientX: ${JSON.stringify(x)}, clientY: ${JSON.stringify(y)}, button: 0 };
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, pointerType: ${JSON.stringify(mobile ? "touch" : "mouse")}, isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, pointerType: ${JSON.stringify(mobile ? "touch" : "mouse")}, isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', base));
      return true;
    })()`);
  };

  const clickPoint = async (x, y) => {
    if (cdpInputDegraded) {
      await domClickAt(x, y);
      return;
    }
    try {
      if (mobile) {
        await cdp.send(
          "Input.dispatchTouchEvent",
          {
            type: "touchStart",
            touchPoints: [{ x, y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
          },
          3000,
        );
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, 3000);
      } else {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 3000);
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button: "left", clickCount: 1 },
          3000,
        );
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
          3000,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("CDP timeout")) {
        // Headless Edge/Chromium (--disable-gpu) compositor InputRouter ACK can stall;
        // degrade cleanly to hit-tested DOM events at the same viewport coordinates.
        cdpInputDegraded = true;
        await cdp.send("Page.bringToFront", {}, 2000).catch(() => {});
        await domClickAt(x, y);
        return;
      }
      throw err;
    }
  };

  const clickVisible = async (selector, textMatch = "") => {
    const pt = await evalJS(`(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        let cur = el;
        while (cur && cur !== document.body) {
          const st = getComputedStyle(cur);
          if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
          cur = cur.parentElement;
        }
        return true;
      };
      const cands = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const matched = cands.filter((el) => isVisible(el) && (${JSON.stringify(textMatch)} === '' || (el.innerText || el.textContent || '').includes(${JSON.stringify(textMatch)})));
      const target = matched[matched.length - 1] || null;
      if (!target) return null;
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = target.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), txt: (target.innerText || '').trim().slice(0, 40) };
    })()`);
    if (!pt) return null;
    await sleep(40);
    await clickPoint(pt.x, pt.y);
    return pt;
  };

  const navigateAndWait = async (url, waitMs = 600) => {
    let done = false;
    const loaded = new Promise((resolve) => {
      const t = setTimeout(() => {
        if (!done) {
          done = true;
          resolve();
        }
      }, 6000);
      cdp.on("Page.loadEventFired", () => {
        if (!done) {
          done = true;
          clearTimeout(t);
          resolve();
        }
      });
    });
    await cdp.send("Page.navigate", { url });
    await loaded;
    if (waitMs > 0) await sleep(waitMs);
  };

  return { cdp, diag, evalJS, clickPoint, clickVisible, navigateAndWait };
}

async function run() {
  if (!fs.existsSync(path.join(H5_DIST, "index.html"))) {
    throw new Error(`未找到 H5 构建产物 (${H5_DIST})，请先执行 npm --prefix apps/mobile-uniappx run build:h5`);
  }
  if (!fs.existsSync(path.join(HUD_LIB, "pageservice.mjs"))) {
    throw new Error(`未找到 magpie-hud lib 目录 (${HUD_LIB})，可通过 MAGPIE_PLUGIN_PACK_DIR 指定`);
  }

  const browserCandidates = resolveBrowserCandidates();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-3end-e2e-"));
  const fakeHome = path.join(tmpRoot, "home");
  const hubDir = path.join(tmpRoot, "hubd");
  const chDir = path.join(tmpRoot, "channel");
  const gitRepo = path.join(tmpRoot, "demo-repo");
  const profileDir = path.join(tmpRoot, "edge-profile");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(path.join(chDir, "asks"), { recursive: true });
  fs.mkdirSync(gitRepo, { recursive: true });

  // Prepare an isolated Git repo with one clean commit + one uncommitted edit
  execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "e2e@magpie.local"], { cwd: gitRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Magpie E2E"], { cwd: gitRepo, stdio: "ignore" });
  fs.writeFileSync(path.join(gitRepo, "app.js"), "export const version = 1;\n");
  execFileSync("git", ["add", "app.js"], { cwd: gitRepo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });
  fs.writeFileSync(path.join(gitRepo, "app.js"), "export const version = 2;\n");
  const logCountBefore = execFileSync("git", ["rev-list", "--count", "HEAD"], {
    cwd: gitRepo,
    encoding: "utf8",
  }).trim();

  // Seed one valid low-risk test approval ask matching /^ask_[A-Za-z0-9]{1,40}$/
  fs.writeFileSync(
    path.join(chDir, "asks", "ask_e2elow1.json"),
    JSON.stringify({
      id: "ask_e2elow1",
      kind: "approval",
      test: true,
      sessionId: "claude:e2e-1",
      host: "claude",
      at: Date.now(),
      toolName: "Read",
      arguments: JSON.stringify({ file: "app.js" }),
      reason: "读取 app.js 检查版本",
    }),
  );

  const prevEnv = {
    MAGPIE_AGENTS_HOME: process.env.MAGPIE_AGENTS_HOME,
    MAGPIE_HUBD_DIR: process.env.MAGPIE_HUBD_DIR,
    MAGPIE_HUD_CHANNEL: process.env.MAGPIE_HUD_CHANNEL,
    MAGPIE_HUD_OFFLINE: process.env.MAGPIE_HUD_OFFLINE,
  };
  process.env.MAGPIE_AGENTS_HOME = fakeHome;
  process.env.MAGPIE_HUBD_DIR = hubDir;
  process.env.MAGPIE_HUD_CHANNEL = chDir;
  process.env.MAGPIE_HUD_OFFLINE = "1";

  const { createHubServer } = await import(
    pathToFileURL(path.join(HUBX_ROOT, "services", "magpie-hubd", "src", "hub-server.mjs")).href
  );
  const { createPageService } = await import(pathToFileURL(path.join(HUD_LIB, "pageservice.mjs")).href);

  const hub = await createHubServer({
    dataDir: hubDir,
    hudLibDir: HUD_LIB,
    channelDirOverride: chDir,
    directHost: HOST,
    directPort: 0,
    enableLoopbackMcp: false,
  });
  await hub.start();

  // Benchmark cold vs single-flight hot cache on hud.snapshot
  const tCold0 = Date.now();
  await hub.handleRpc("hud.snapshot", { period: "24h", scope: "all" });
  const coldSnapshotMs = Date.now() - tCold0;
  const tHot0 = Date.now();
  await hub.handleRpc("hud.snapshot", { period: "24h", scope: "all" });
  const hotSnapshotMs = Date.now() - tHot0;

  const pageSvc = createPageService({ port: 0, engine: null });
  const pcPort = await pageSvc.start();
  const h5Srv = await startStaticH5(H5_DIST);

  let browserProc = null;
  let debugPort = 0;
  let browserVersion = null;
  let pcTab = null;
  let h5Tab = null;
  let currentStep = "browser_ready";
  try {
    const launched = await launchHeadlessBrowser(browserCandidates, profileDir);
    browserProc = launched.browserProc;
    debugPort = launched.debugPort;
    browserVersion = launched.browserVersion;

    // ── 1) PC WebApp (1280x800): Settings Remote Card + Collab Center ──
    currentStep = "pc_settings_remote_card";
    pcTab = await openBrowserTab(debugPort, 1280, 800, false);
    await pcTab.navigateAndWait(`${PROTO}${HOST}:${pcPort}/app.html?tab=settings`, 1200);

    const pcSettings = await pcTab.evalJS(`(async () => {
      // Handle optional >=5s #boot-splash overlay cleanly (skip immediately for automation)
      const bootSplashSeen = Boolean(document.querySelector('#boot-splash'));
      let bootSplashSkipped = !bootSplashSeen;
      if (bootSplashSeen) {
        const triggerSkip = () => {
          const skipBtn = document.querySelector('#boot-skip');
          if (skipBtn) skipBtn.click();
          else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        };
        triggerSkip();
        for (let i = 0; i < 40; i++) {
          if (!document.querySelector('#boot-splash')) {
            bootSplashSkipped = true;
            break;
          }
          if (i === 6 || i === 15) triggerSkip();
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      let sec = null;
      for (let i = 0; i < 20; i++) {
        sec = document.querySelector('#sec-remote');
        if (sec) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!sec) return { found: false, bootSplashSeen, bootSplashSkipped };
      const btn = Array.from(sec.querySelectorAll('button')).find((b) => b.textContent.includes('生成配对码'));
      if (btn) btn.click();
      let hasSvg = false;
      let text = '';
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        hasSvg = Boolean(sec.querySelector('svg'));
        text = sec.innerText.replace(/\\s+/g, ' ').trim();
        if (hasSvg && /OTP\\s+[A-Z0-9-]+/i.test(text)) break;
      }
      // Test QR lightbox open + Esc close
      const qrThumb = sec.querySelector('.qr-thumb');
      if (qrThumb) qrThumb.click();
      await new Promise((r) => setTimeout(r, 150));
      const lightboxOpened = Boolean(document.querySelector('.qr-lightbox svg'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const lightboxClosed = !document.querySelector('.qr-lightbox');
      // Test Command Palette open + filter + Esc close
      const cmdBtn = document.querySelector('#btn-cmdk');
      if (cmdBtn) cmdBtn.click();
      await new Promise((r) => setTimeout(r, 150));
      const cmdkOpened = Boolean(document.querySelector('.cmdk-modal .cmdk-item'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const cmdkClosed = !document.querySelector('#cmdk-backdrop');
      const bodyFontPx = parseFloat(getComputedStyle(document.body).fontSize) || 0;
      const hasEmoji = /[\\u{1F300}-\\u{1FAFF}\\u{2600}-\\u{27BF}]/u.test(document.body.innerText);
      return {
        found: true,
        bootSplashSeen,
        bootSplashSkipped,
        hasSvg,
        hasOtp: /OTP\\s+[A-Z0-9-]+/i.test(text),
        hasCountdown: /剩余\\s+\\d+s/.test(text),
        lightboxOpened,
        lightboxClosed,
        cmdkOpened,
        cmdkClosed,
        bodyFontPx,
        hasEmoji,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      };
    })()`);

    currentStep = "pc_collab_view";
    await pcTab.navigateAndWait(`${PROTO}${HOST}:${pcPort}/app.html?tab=collab&anim=0`, 400);
    let pcCollab = { scrollW: 0, innerW: 1280, hasCollabGrid: false };
    for (let i = 0; i < 30; i++) {
      pcCollab = await pcTab.evalJS(`(() => {
        const skipBtn = document.querySelector('#boot-skip');
        if (skipBtn && document.querySelector('#boot-splash')) skipBtn.click();
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          hasCollabGrid: !document.querySelector('#boot-splash') && Boolean(document.querySelector('.collab-grid')),
        };
      })()`);
      if (pcCollab.hasCollabGrid) break;
      await sleep(250);
    }

    // Issue fresh pairing URI via PC Bridge (/api/remote-hub/pair)
    currentStep = "pc_issue_pair_offer";
    const pairOfferRes = await (await fetch(`${PROTO}${HOST}:${pcPort}/api/remote-hub/pair`, { method: "POST" })).json();
    assert.equal(pairOfferRes.ok, true, "PC bridge should issue pairing offer");
    const pairUri = pairOfferRes.uri;

    // ── 2) Mobile H5 (390x844): First Screen ──
    currentStep = "h5_first_screen";
    h5Tab = await openBrowserTab(debugPort, 390, 844, true);
    await h5Tab.navigateAndWait(`${PROTO}${HOST}:${h5Srv.port}/`, 1200);

    const h5FirstScreen = await h5Tab.evalJS(`(() => ({
      hash: location.hash,
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      hasEmoji: /[🔧📎🎙️⚡⚠☑☐📌📁📄↳]/.test(document.body.innerText),
    }))()`);

    // ── 2B) Zero-Host Standalone Intel Check: 8 providers visible BEFORE pairing any PC! ──
    currentStep = "h5_standalone_intel";
    await h5Tab.clickVisible(".uni-tabbar__item", "算力");
    await sleep(700);
    const standaloneIntelCheck = await h5Tab.evalJS(`(() => {
      const txt = document.body.innerText;
      const providers = ['Antigravity', 'Codex', 'Claude', 'MiniMax', 'Grok', 'Kimi', 'Copilot', 'Cursor'];
      const found = providers.filter((p) => txt.includes(p));
      return {
        foundCount: found.length,
        hasStandaloneLabel: txt.includes('独立直连模式'),
        scrollW: document.documentElement.scrollWidth,
      };
    })()`);
    await h5Tab.clickVisible(".uni-tabbar__item", "指挥台");
    await sleep(500);

    // ── 3) Pair -> Real X25519 + ChaCha20 E2EE Handshake ──
    currentStep = "h5_pairing_handshake";
    await h5Tab.clickVisible(".primary-btn", "扫码或粘贴配对");
    await sleep(800);

    const previewVisible = await h5Tab.evalJS(`(async () => {
      const uri = ${JSON.stringify(pairUri)};
      const ta = document.querySelector('textarea');
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, uri);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      return document.body.innerText.includes('条候选');
    })()`);

    const bindClicked = await h5Tab.clickVisible(".bind-btn", "建立加密配对");
    let pairedState = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      pairedState = await h5Tab.evalJS(`(() => {
        const txt = document.body.innerText;
        return {
          hash: location.hash,
          showsOnline: txt.includes('ONLINE'),
          showsPendingAsk: txt.includes('读取 app.js 检查版本'),
          scrollW: document.documentElement.scrollWidth,
        };
      })()`);
      if (pairedState.showsOnline && pairedState.showsPendingAsk) break;
    }

    // ── 4) Remote Control PC HUD to slim 44px left-vertical & Approve Pending Ask over E2EE ──
    currentStep = "h5_remote_ctrl_and_approve";
    const pcLeftClicked = await h5Tab.clickVisible(".c-pill", "左竖");
    await sleep(600);
    const pcHudAfterRemoteCtrl = hub.hud.readSettings();

    const allowClicked = await h5Tab.clickVisible(".btn-allow", "允许一次");
    let clearedFromUi = false;
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      clearedFromUi = await h5Tab.evalJS(`!document.body.innerText.includes('读取 app.js 检查版本')`);
      if (clearedFromUi) break;
    }
    const serverInboxAfterApprove = await hub.inbox.getInbox();

    // ── 5) Collab: Create Bot + Group -> Open Room -> Send Message ──
    currentStep = "h5_collab_and_room";
    await h5Tab.clickVisible(".uni-tabbar__item", "协作");
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const ready = await h5Tab.evalJS(`document.body.innerText.includes('Bot 通讯录')`);
      if (ready) break;
    }

    await h5Tab.clickVisible(".hdr-btn", "+ Bot");
    for (let i = 0; i < 20; i++) {
      await sleep(100);
      const hasInp = await h5Tab.evalJS(`Array.from(document.querySelectorAll('input')).some((i) => (i.placeholder || '').includes('ClaudeArch'))`);
      if (hasInp) break;
    }
    await h5Tab.evalJS(`(() => {
      const setInput = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const inp = Array.from(document.querySelectorAll('input')).find((i) => (i.placeholder || '').includes('ClaudeArch'));
      if (inp) setInput(inp, 'ClaudeE2E');
    })()`);
    await h5Tab.clickVisible(".submit-btn", "保存 Bot");
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      const ok = await h5Tab.evalJS(`document.body.innerText.includes('ClaudeE2E')`);
      if (ok) break;
    }

    await h5Tab.clickVisible(".hdr-btn", "+ 群组");
    for (let i = 0; i < 20; i++) {
      await sleep(100);
      const hasInp = await h5Tab.evalJS(`Array.from(document.querySelectorAll('input')).some((i) => (i.placeholder || '').includes('群组名称'))`);
      if (hasInp) break;
    }
    await h5Tab.evalJS(`(() => {
      const setInput = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const nameInp = Array.from(document.querySelectorAll('input')).find((i) => (i.placeholder || '').includes('群组名称'));
      const wsInp = Array.from(document.querySelectorAll('input')).find((i) => (i.placeholder || '').includes('绝对路径'));
      if (nameInp) setInput(nameInp, 'CoreTeam');
      if (wsInp) setInput(wsInp, ${JSON.stringify(gitRepo)});
    })()`);
    await h5Tab.clickVisible(".submit-btn", "创建群组");
    let collabCreated = { hasBot: false, hasGroup: false, scrollW: 390 };
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      collabCreated = await h5Tab.evalJS(`(() => ({
        hasBot: document.body.innerText.includes('ClaudeE2E'),
        hasGroup: document.body.innerText.includes('CoreTeam'),
        scrollW: document.documentElement.scrollWidth,
      }))()`);
      if (collabCreated.hasBot && collabCreated.hasGroup) break;
    }

    await h5Tab.clickVisible(".grp-card", "CoreTeam");
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      const roomReady = await h5Tab.evalJS(
        `location.hash.includes('/pages/collab/room') && Array.from(document.querySelectorAll('input')).some((el) => (el.placeholder || '').includes('输入消息'))`,
      );
      if (roomReady) break;
      if (i === 5) await h5Tab.clickVisible(".grp-card", "CoreTeam");
    }

    await h5Tab.evalJS(`(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const inp = Array.from(document.querySelectorAll('input')).find((i) => (i.placeholder || '').includes('输入消息'));
      if (inp) {
        inp.focus();
        setter.call(inp, '检查 app.js 并准备隐藏检查点');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await sleep(120);
    await h5Tab.clickVisible(".send-btn", "发送");
    let roomMsgOk = false;
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      roomMsgOk = await h5Tab.evalJS(`document.body.innerText.includes('检查 app.js 并准备隐藏检查点')`);
      if (roomMsgOk) break;
    }
    const roomScrollW = await h5Tab.evalJS(`document.documentElement.scrollWidth`);
    const createdGroup = hub.botGroup.listGroups()[0];
    const serverRoomMsgs = createdGroup ? hub.botGroup.listRoomMessages(createdGroup.id, 20).length : 0;

    // ── 6) Workspace: File Tree -> Checkpoint Create -> Mutate Disk -> UI Restore ──
    currentStep = "h5_workspace_checkpoint_restore";
    const clickedWorkspace = Boolean(await h5Tab.clickVisible(".sm-btn", "工作区"));
    let wsFiles = {
      clickedWorkspace,
      hash: "",
      hasFileTag: false,
      hasEmoji: false,
      scrollW: 390,
      textSnippet: "",
    };
    for (let i = 0; i < 35; i++) {
      await sleep(200);
      wsFiles = await h5Tab.evalJS(`(() => {
        const txt = document.body.innerText || '';
        return {
          clickedWorkspace: ${JSON.stringify(clickedWorkspace)},
          hash: location.hash,
          hasFileTag: location.hash.includes('/pages/workspace/index') && txt.includes('FILE') && txt.includes('app.js'),
          hasEmoji: /[📁📄]/.test(txt),
          scrollW: document.documentElement.scrollWidth,
          textSnippet: txt.replace(/\\s+/g, ' ').trim().slice(0, 240),
        };
      })()`);
      if (wsFiles.hasFileTag) break;
      if ((i === 4 || i === 12) && !wsFiles.hash.includes("/pages/workspace/index")) {
        await h5Tab.clickVisible(".sm-btn", "工作区");
      }
    }

    await h5Tab.clickVisible(".seg", "检查点");
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      const cpTabReady = await h5Tab.evalJS(`document.body.innerText.includes('创建隐藏检查点')`);
      if (cpTabReady) break;
      if (i === 5) await h5Tab.clickVisible(".seg", "检查点");
    }
    await h5Tab.clickVisible(".sm-btn", "创建隐藏检查点");
    let cpCreated = false;
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      cpCreated = await h5Tab.evalJS(`document.body.innerText.includes('refs/magpie-hub/checkpoints/')`);
      if (cpCreated) break;
    }

    // Mutate disk file after checkpoint, then trigger UI rollback and confirm Vapor modal
    fs.writeFileSync(path.join(gitRepo, "app.js"), "export const version = 999;\n");
    await h5Tab.clickVisible(".restore-btn", "回滚");
    await sleep(350);
    const confirmedModal =
      (await h5Tab.clickVisible(".uni-modal-dialog__action--confirm", "确认回滚")) ||
      (await h5Tab.clickVisible(".uni-modal__btn_primary", "确认回滚"));

    let restoredDiskContent = "";
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      restoredDiskContent = fs.readFileSync(path.join(gitRepo, "app.js"), "utf8").replace(/\r\n/g, "\n");
      if (restoredDiskContent === "export const version = 2;\n") break;
    }
    const logCountAfter = execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: gitRepo,
      encoding: "utf8",
    }).trim();

    // ── 7) Sessions, Compute, Profile, Voice at 390px ──
    currentStep = "h5_other_tabs_and_voice";
    const otherPages = [];
    for (const tabLabel of ["会话", "算力", "我的"]) {
      await h5Tab.evalJS(`location.hash = '#/'`);
      await sleep(250);
      await h5Tab.clickVisible(".uni-tabbar__item", tabLabel);
      await sleep(600);
      const st = await h5Tab.evalJS(`(() => ({
        tab: ${JSON.stringify(tabLabel)},
        hash: location.hash,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        hasEmoji: /[🔧📎🎙️⚡⚠☑☐📌📁📄↳]/.test(document.body.innerText),
      }))()`);
      otherPages.push(st);
    }

    await h5Tab.clickVisible(".setting-row", "语音中枢");
    await sleep(700);
    await h5Tab.clickVisible(".orb-ring", "点击说话");
    await sleep(400);
    const voicePage = await h5Tab.evalJS(`(() => ({
      hash: location.hash,
      scrollW: document.documentElement.scrollWidth,
      stillStuckListening: document.body.innerText.includes('聆听中'),
    }))()`);

    // ── 8) Verify PC Bridge Sees Paired Mobile Device ──
    const pcStatusAfterPair = await (await fetch(`${PROTO}${HOST}:${pcPort}/api/remote-hub`)).json();

    const report = {
      browser: browserVersion,
      hubdPerf: { coldSnapshotMs, hotSnapshotMs },
      pc1280: {
        settingsRemoteCard: pcSettings,
        collabView: pcCollab,
        pairedDevicesSeenOnPc: (pcStatusAfterPair.devices || []).length,
        diagnostics: pcTab.diag,
      },
      h5_390: {
        firstScreen: h5FirstScreen,
        standaloneIntelCheck,
        remotePcHudControl: {
          clickedLeftVertical: Boolean(pcLeftClicked),
          pcPositionAfter: pcHudAfterRemoteCtrl?.position ?? "",
        },
        pairingAndE2eeHandshake: { previewVisible, bindClicked: Boolean(bindClicked), ...pairedState },
        approvalClosedLoop: {
          allowClicked: Boolean(allowClicked),
          clearedFromUi,
          serverInboxRemaining: serverInboxAfterApprove.items.length,
        },
        collabAndRoomLoop: {
          ...collabCreated,
          roomMsgOk,
          roomScrollW,
          serverBots: hub.botGroup.listBots().length,
          serverGroups: hub.botGroup.listGroups().length,
          serverRoomMsgs,
        },
        workspaceLoop: {
          ...wsFiles,
          cpCreated,
          confirmedModal: Boolean(confirmedModal),
          checkpointRestoredDiskMatch: restoredDiskContent === "export const version = 2;\n",
          gitLogUntouched: logCountAfter === logCountBefore,
        },
        otherPages,
        voicePage,
        h5Server404s: h5Srv.reqs.filter((r) => r.status >= 400),
        diagnostics: h5Tab.diag,
      },
    };

    // Strict assertions
    assert.ok(hotSnapshotMs < 100, `Hot snapshot should be < 100ms, got ${hotSnapshotMs}ms`);
    assert.equal(pcSettings.bootSplashSkipped, true, "PC #boot-splash failed to dismiss on skip");
    assert.equal(pcSettings.found, true, "PC #sec-remote not found");
    assert.equal(pcSettings.hasSvg, true, "PC QR SVG missing");
    assert.equal(pcSettings.hasOtp, true, "PC OTP missing");
    assert.equal(pcSettings.hasCountdown, true, "PC OTP countdown missing");
    assert.equal(pcSettings.lightboxOpened, true, "PC QR lightbox failed to open");
    assert.equal(pcSettings.lightboxClosed, true, "PC QR lightbox failed to close on Esc");
    assert.equal(pcSettings.cmdkOpened, true, "PC Command Palette failed to open");
    assert.equal(pcSettings.cmdkClosed, true, "PC Command Palette failed to close on Esc");
    assert.ok(pcSettings.bodyFontPx >= 14, `PC body font-size should be >= 14px, got ${pcSettings.bodyFontPx}px`);
    assert.equal(pcSettings.hasEmoji, false, "PC settings view must contain zero emoji");
    assert.ok(pcSettings.scrollW <= pcSettings.innerW, "PC settings horizontal overflow");
    assert.equal(pcCollab.hasCollabGrid, true, "PC collab grid missing");
    assert.ok(pcCollab.scrollW <= pcCollab.innerW, "PC collab horizontal overflow");
    assert.ok(
      report.pc1280.pairedDevicesSeenOnPc >= 1,
      `PC did not see paired device (pcStatus=${JSON.stringify(pcStatusAfterPair)})`,
    );
    assert.deepEqual(pcTab.diag.consoleErrors, [], "PC consoleErrors must be empty");
    assert.deepEqual(pcTab.diag.exceptions, [], "PC exceptions must be empty");
    assert.deepEqual(pcTab.diag.httpErrors, [], "PC httpErrors must be empty");
    assert.deepEqual(pcTab.diag.netFailures, [], "PC netFailures must be empty");

    assert.equal(h5FirstScreen.scrollW, 390, "H5 first screen overflow");
    assert.equal(h5FirstScreen.hasEmoji, false, "H5 first screen contains emoji");
    assert.equal(standaloneIntelCheck.foundCount, 8, "Standalone intel must show all 8 providers without PC");
    assert.equal(standaloneIntelCheck.scrollW, 390, "Standalone intel overflow");
    assert.equal(Boolean(pcLeftClicked), true, "Remote PC HUD left-vertical control not found");
    assert.equal(pcHudAfterRemoteCtrl?.position, "left", "Remote host.control did not update PC HUD position to left");
    assert.equal(previewVisible, true, "H5 pair URI preview missing");
    assert.equal(pairedState?.showsOnline, true, "H5 E2EE handshake did not reach ONLINE");
    assert.equal(pairedState?.showsPendingAsk, true, "H5 did not render pending ask");
    assert.equal(clearedFromUi, true, "H5 ask card not cleared after approval");
    assert.equal(serverInboxAfterApprove.items.length, 0, "Server inbox not cleared after approval");
    assert.equal(collabCreated.hasBot, true, "Bot not shown in collab list");
    assert.equal(collabCreated.hasGroup, true, "Group not shown in collab list");
    assert.equal(roomMsgOk, true, "Room message not echoed in UI");
    assert.ok(serverRoomMsgs >= 1, "Room message not persisted on server");
    assert.equal(roomScrollW, 390, "H5 room overflow");
    assert.equal(
      wsFiles.hasFileTag,
      true,
      `Workspace FILE tag / app.js missing (hash=${wsFiles.hash}, clicked=${wsFiles.clickedWorkspace}, text=${JSON.stringify(wsFiles.textSnippet)})`,
    );
    assert.equal(wsFiles.hasEmoji, false, "Workspace contains emoji");
    assert.equal(cpCreated, true, "Hidden checkpoint not created");
    assert.equal(Boolean(confirmedModal), true, "Checkpoint restore confirm modal not clicked");
    assert.equal(restoredDiskContent, "export const version = 2;\n", "Checkpoint restore did not revert disk file");
    assert.equal(logCountAfter, logCountBefore, "Checkpoint polluted git log");
    for (const p of otherPages) {
      assert.equal(p.scrollW, 390, `H5 tab ${p.tab} overflow`);
      assert.equal(p.hasEmoji, false, `H5 tab ${p.tab} contains emoji`);
    }
    assert.equal(voicePage.scrollW, 390, "H5 voice page overflow");
    assert.equal(voicePage.stillStuckListening, false, "H5 voice orb stuck in listening state");
    assert.deepEqual(report.h5_390.h5Server404s, [], "H5 static server had 404s");
    assert.deepEqual(h5Tab.diag.consoleErrors, [], "H5 consoleErrors must be empty");
    assert.deepEqual(h5Tab.diag.exceptions, [], "H5 exceptions must be empty");
    assert.deepEqual(h5Tab.diag.httpErrors, [], "H5 httpErrors must be empty");
    assert.deepEqual(h5Tab.diag.netFailures, [], "H5 netFailures must be empty");

    if (JSON_MODE) {
      console.log(JSON.stringify({ ok: true, ...report }, null, 2));
    } else {
      console.log(
        `[e2e:three-ends] PASS (${browserVersion}) — snapshot cold=${coldSnapshotMs}ms hot=${hotSnapshotMs}ms | ` +
          `PC 1280px OK (paired=${report.pc1280.pairedDevicesSeenOnPc}) | ` +
          `H5 390px OK (E2EE + Approval=0 + Collab/Room + Checkpoint Restore + Zero Errors/404/Emoji/Overflow)`,
      );
      console.log(JSON.stringify(report, null, 2));
    }
  } catch (err) {
    if (err instanceof Error && !err.message.includes("[step=")) {
      err.message = `[step=${currentStep}] ${err.message}`;
    }
    throw err;
  } finally {
    if (pcTab) pcTab.cdp.close();
    if (h5Tab) h5Tab.cdp.close();
    try {
      browserProc?.kill("SIGKILL");
    } catch {}
    try {
      h5Srv.server.closeAllConnections?.();
      h5Srv.server.close();
    } catch {}
    await Promise.race([pageSvc.stop(), sleep(3000)]).catch(() => {});
    await Promise.race([hub.stop(), sleep(3000)]).catch(() => {});
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await sleep(250);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

const OVERALL_TIMEOUT_MS = Number(process.env.MAGPIE_E2E_TIMEOUT_MS || 90_000);
const watchdog = setTimeout(() => {
  console.error(`[e2e:three-ends] FAILED: Hard timeout exceeded (${OVERALL_TIMEOUT_MS}ms)`);
  process.exit(1);
}, OVERALL_TIMEOUT_MS);
watchdog.unref?.();

run()
  .then(() => {
    clearTimeout(watchdog);
    process.exit(0);
  })
  .catch((err) => {
    clearTimeout(watchdog);
    console.error("[e2e:three-ends] FAILED:", err);
    process.exit(1);
  });
