// 从 PC 端 magpie-hud 真实矢量引擎 (pet/skins.mjs + shared/icons.mjs) 1:1 光栅化移动端高清透明 PNG 精灵与图标
// 用法：node scripts/gen-mobile-pet-sprites.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUBX_ROOT = path.resolve(HERE, "..");
const PACK_ROOT = process.env.MAGPIE_PLUGIN_PACK_DIR
  ? path.resolve(process.env.MAGPIE_PLUGIN_PACK_DIR)
  : path.resolve(HUBX_ROOT, "..", "magpie-plugin-pack");
const HUD_WEBAPP = path.join(PACK_ROOT, "plugins", "magpie-hud", "webapp");
const PET_OUT = path.join(HUBX_ROOT, "apps", "mobile-uniappx", "static", "pet");
const UI_OUT = path.join(HUBX_ROOT, "apps", "mobile-uniappx", "static", "ui");

fs.mkdirSync(PET_OUT, { recursive: true });
fs.mkdirSync(UI_OUT, { recursive: true });

const HOST = "127.0.0.1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getFreePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, HOST, () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

function findBrowser() {
  const cands = [
    process.env.MAGPIE_E2E_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("未找到可用的 Edge/Chrome 浏览器用于光栅化 PC 矢量桌宠精灵");
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const HARNESS_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;background:transparent">
<script type="module">
import { buildPetSvg } from '/pet/skins.mjs';
import { uiIcon } from '/shared/icons.mjs';

function svgToPngB64(svgEl, width, height) {
  return new Promise((resolve, reject) => {
    svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svgEl.setAttribute('width', String(width));
    svgEl.setAttribute('height', String(height));
    const xml = new XMLSerializer().serializeToString(svgEl);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const url = c.toDataURL('image/png');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    img.onerror = (e) => reject(new Error('Image load failed: ' + String(e)));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  });
}

window.__renderAll = async () => {
  const petSpecs = [
    { file: 'real-idle.png', skin: 'real', mood: 'idle', pose: 'perch' },
    { file: 'real-peck.png', skin: 'real', mood: 'idle', pose: 'peck', peckTransform: true },
    { file: 'real-working.png', skin: 'real', mood: 'working', pose: 'perch' },
    { file: 'real-waiting.png', skin: 'real', mood: 'waiting', pose: 'perch' },
    { file: 'real-happy.png', skin: 'real', mood: 'happy', pose: 'celebrate' },
    { file: 'real-sleep.png', skin: 'real', mood: 'sleep', pose: 'sleep' },
    { file: 'cyber-idle.png', skin: 'cyber', mood: 'idle', pose: 'perch' },
    { file: 'mecha-idle.png', skin: 'mecha', mood: 'idle', pose: 'perch' },
    { file: 'ink-idle.png', skin: 'ink', mood: 'idle', pose: 'perch' },
    { file: 'spirit-idle.png', skin: 'spirit', mood: 'idle', pose: 'perch' },
    { file: 'pixel-idle.png', skin: 'pixel', mood: 'idle', pose: 'perch' },
  ];

  const pets = {};
  for (const spec of petSpecs) {
    const svg = buildPetSvg({ skin: spec.skin, mood: spec.mood, pose: spec.pose, size: 192 });
    if (spec.peckTransform) {
      const bodyG = svg.querySelector('.pet-body-group');
      const headG = svg.querySelector('.pet-head-group');
      const tailG = svg.querySelector('.pet-tail-group');
      if (bodyG) bodyG.setAttribute('transform', 'translate(-4, 9) rotate(-22 58 94)');
      if (headG) headG.setAttribute('transform', 'translate(-2, 3) rotate(-22 45 48)');
      if (tailG) tailG.setAttribute('transform', 'rotate(-14 74 76)');
    }
    pets[spec.file] = await svgToPngB64(svg, 192, 192);
  }

  const iconNames = ['overview', 'chat', 'checklist', 'note', 'sparkles', 'moon', 'phone', 'chevronDown', 'chevronUp'];
  const variants = [
    { suffix: '', color: '#9aa4b4' },
    { suffix: '-on', color: '#061317' },
    { suffix: '-cyan', color: '#2bc4d8' },
  ];
  const icons = {};
  for (const name of iconNames) {
    for (const v of variants) {
      const svg = uiIcon(name, 48);
      svg.setAttribute('color', v.color);
      // Replace currentColor explicitly for standalone SVG data URI rendering
      const nodes = [svg, ...svg.querySelectorAll('*')];
      for (const n of nodes) {
        if (n.getAttribute('stroke') === 'currentColor') n.setAttribute('stroke', v.color);
        if (n.getAttribute('fill') === 'currentColor') n.setAttribute('fill', v.color);
      }
      icons[name + v.suffix + '.png'] = await svgToPngB64(svg, 48, 48);
    }
  }
  return { pets, icons };
};
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const clean = decodeURIComponent((req.url || "/").split("?")[0]);
  if (clean === "/harness.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(HARNESS_HTML);
  }
  const fp = path.join(HUD_WEBAPP, clean);
  if (!fp.startsWith(HUD_WEBAPP) || !fs.existsSync(fp)) {
    res.writeHead(404);
    return res.end("Not found");
  }
  const ext = path.extname(fp).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(fp).pipe(res);
});

await new Promise((r) => server.listen(0, HOST, r));
const port = server.address().port;
const debugPort = await getFreePort();
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pet-raster-"));
const browserBin = findBrowser();

const proc = spawn(
  browserBin,
  [
    "--headless=new",
    `--remote-debugging-address=${HOST}`,
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--no-proxy-server",
    "about:blank",
  ],
  { stdio: "ignore" },
);

let ws = null;
try {
  let ok = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://${HOST}:${debugPort}/json/version`);
      if (r.ok) { ok = true; break; }
    } catch {}
    await sleep(150);
  }
  if (!ok) throw new Error("Headless browser CDP failed to start");

  const target = await (await fetch(`http://${HOST}:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

  let seq = 1;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data.toString());
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://${HOST}:${port}/harness.html` });
  await sleep(600);

  const evalRes = await send("Runtime.evaluate", {
    expression: "window.__renderAll()",
    returnByValue: true,
    awaitPromise: true,
  });
  if (evalRes.exceptionDetails) {
    throw new Error("Render exception: " + JSON.stringify(evalRes.exceptionDetails));
  }
  const { pets, icons } = evalRes.result.value;
  let petCount = 0;
  let iconCount = 0;
  for (const [file, b64] of Object.entries(pets)) {
    fs.writeFileSync(path.join(PET_OUT, file), Buffer.from(b64, "base64"));
    petCount += 1;
  }
  for (const [file, b64] of Object.entries(icons)) {
    fs.writeFileSync(path.join(UI_OUT, file), Buffer.from(b64, "base64"));
    iconCount += 1;
  }
  console.log(`[gen-mobile-pet-sprites] OK — generated ${petCount} pet sprites (192x192) + ${iconCount} linear UI icons (48x48) directly from PC skins.mjs & icons.mjs`);
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
