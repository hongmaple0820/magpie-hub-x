import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { classifyCandidate, isTailscaleHost, orderCandidates } from "../../../packages/protocol/src/index.mjs";

const TAILSCALE_CGNAT_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const RFC1918_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const TUN_BENCHMARK_RE = /^198\.(?:18|19)\./;
const LINK_LOCAL_RE = /^169\.254\./;
const VIRTUAL_IFACE_RE = /(?:vethernet|wsl|hyper-v|clash|flclash|meta|mihomo|docker|vmware|virtualbox|vbox|loopback|tun|tap)/i;
const QUICK_TUNNEL_RE = new RegExp("https://[a-z0-9-]+\\.try" + "cloudflare\\.com", "i");

const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,250}$/;
const SAFE_BIND_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,250}|::1)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;&|`$<>()!*?\\{}\[\]\s'"]/;

function assertPort(val, label) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid ${label}: ${val}`);
  }
  return n;
}

export function isFakeIpV4(ip) {
  const s = String(ip || "").trim();
  return TUN_BENCHMARK_RE.test(s);
}

export function nextFailoverProtocol(current) {
  const cur = String(current || "").trim().toLowerCase();
  if (cur === "http2") return "quic";
  if (cur === "quic") return "http2";
  return "http2";
}

export function findBinary(name, extraCandidates = []) {
  for (const cand of extraCandidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return name;
}

export function findCloudflaredBin() {
  const bin = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const home = homedir();
  const candidates = [
    join(home, ".magpie-hubd", "bin", bin),
    join(home, ".kestrel", "bin", bin),
    join(home, ".local-mcp-hub", "bin", bin),
    ...(process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
          "C:\\Program Files\\cloudflared\\cloudflared.exe",
        ]
      : ["/usr/local/bin/cloudflared", "/opt/homebrew/bin/cloudflared"]),
  ];
  return findBinary("cloudflared", candidates);
}

export function findTailscaleBin() {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Tailscale\\tailscale.exe",
        "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
      ]
    : ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  return findBinary("tailscale", candidates);
}

export function validateSshTarget(target) {
  const t = String(target ?? "").trim();
  if (!t || t.startsWith("-") || CONTROL_CHAR_RE.test(t) || SHELL_META_RE.test(t) || !SAFE_SSH_TARGET_RE.test(t)) {
    throw new Error("Invalid SSH target (rejected by option-injection fence)");
  }
  return t;
}

export function buildSshReverseArgs({
  localPort,
  remotePort,
  bindHost = "127.0.0.1",
  target,
  identityFile = "",
  port = null,
}) {
  const lPort = assertPort(localPort, "localPort");
  const rPort = assertPort(remotePort, "remotePort");
  const safeTarget = validateSshTarget(target);
  const safeBind = String(bindHost || "127.0.0.1").trim();
  if (!safeBind || safeBind.startsWith("-") || CONTROL_CHAR_RE.test(safeBind) || !SAFE_BIND_HOST_RE.test(safeBind)) {
    throw new Error("Invalid SSH bindHost");
  }

  const args = [
    "-N",
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-R", `${safeBind}:${rPort}:127.0.0.1:${lPort}`,
  ];

  if (port !== null && port !== undefined && port !== "") {
    args.push("-p", String(assertPort(port, "sshPort")));
  }
  if (identityFile) {
    const idf = String(identityFile).trim();
    if (idf.startsWith("-") || CONTROL_CHAR_RE.test(idf)) {
      throw new Error("Invalid SSH identityFile path");
    }
    args.push("-i", idf);
  }
  args.push("--", safeTarget);
  return args;
}

export function collectLocalAddresses(ifs = networkInterfaces()) {
  const lanEntries = [];
  const tailscaleDirect = [];
  const ignored = [];
  let hasFakeIpTun = false;

  for (const [iface, list] of Object.entries(ifs || {})) {
    for (const item of list || []) {
      if (!item || item.family !== "IPv4" || item.internal) continue;
      const ip = String(item.address || "").trim();
      if (!ip) continue;

      if (ip.startsWith("127.")) {
        ignored.push({ iface, ip, reason: "loopback" });
        continue;
      }
      if (LINK_LOCAL_RE.test(ip)) {
        ignored.push({ iface, ip, reason: "link-local" });
        continue;
      }
      if (TUN_BENCHMARK_RE.test(ip)) {
        hasFakeIpTun = true;
        ignored.push({ iface, ip, reason: "tun-fake-ip" });
        continue;
      }
      if (TAILSCALE_CGNAT_RE.test(ip)) {
        if (!tailscaleDirect.includes(ip)) tailscaleDirect.push(ip);
        continue;
      }
      if (RFC1918_RE.test(ip)) {
        const isVirtual = VIRTUAL_IFACE_RE.test(iface);
        lanEntries.push({ iface, ip, isVirtual });
      }
    }
  }

  // Physical adapters (WLAN / Ethernet) rank before virtual adapters (vEthernet / WSL / Clash)
  lanEntries.sort((a, b) => Number(a.isVirtual) - Number(b.isVirtual));
  const lan = [];
  const physicalLan = [];
  const virtualLan = [];
  for (const entry of lanEntries) {
    if (!lan.includes(entry.ip)) lan.push(entry.ip);
    if (entry.isVirtual) {
      if (!virtualLan.includes(entry.ip)) virtualLan.push(entry.ip);
    } else if (!physicalLan.includes(entry.ip)) {
      physicalLan.push(entry.ip);
    }
  }

  return { lan, physicalLan, virtualLan, tailscaleDirect, ignored, lanDetails: lanEntries, hasFakeIpTun };
}

function parseOccupiedServePorts(serveStatusText) {
  const ports = new Set();
  for (const rawLine of String(serveStatusText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = /^https:\/\/[^:\s/]+(?::(\d+))?/i.exec(line);
    if (m) {
      ports.add(m[1] ? Number(m[1]) : 443);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

export function probeTailscale({ execFileFn = execFileSync } = {}) {
  const tsBin = execFileFn === execFileSync ? findTailscaleBin() : "tailscale";
  try {
    const raw = execFileFn(tsBin, ["status", "--json"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw || "{}");
    const backendState = String(parsed.BackendState || "Unknown");
    const dnsName = String(parsed.Self?.DNSName || "").replace(/\.$/, "");
    const tailscaleIps = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
    const ipv4 = tailscaleIps.find((ip) => TAILSCALE_CGNAT_RE.test(String(ip))) || null;
    const capMap = parsed.Self?.CapMap || {};
    const funnelCap = Object.prototype.hasOwnProperty.call(capMap, "funnel");

    let serveStatusText = "";
    try {
      serveStatusText = execFileFn(tsBin, ["serve", "status"], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      serveStatusText = String(e?.stdout || "") + String(e?.stderr || "");
    }

    const occupiedServePorts = parseOccupiedServePorts(serveStatusText);
    const preferredPorts = [4310, 4311, 8444, 10000];
    const suggestedServePort = preferredPorts.find((p) => !occupiedServePorts.includes(p)) ?? 4312;

    return {
      installed: true,
      binaryPath: tsBin,
      running: backendState === "Running",
      backendState,
      dnsName: dnsName || null,
      ipv4,
      funnelCap,
      occupiedServePorts,
      suggestedServePort,
    };
  } catch (err) {
    return {
      installed: false,
      binaryPath: null,
      running: false,
      backendState: "Unavailable",
      dnsName: null,
      ipv4: null,
      funnelCap: false,
      occupiedServePorts: [],
      suggestedServePort: 4310,
      error: String(err?.message || err),
    };
  }
}

export function probeCloudflared({ execFileFn = execFileSync } = {}) {
  const cfBin = execFileFn === execFileSync ? findCloudflaredBin() : "cloudflared";
  try {
    const out = execFileFn(cfBin, ["--version"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const text = String(out || "").trim();
    const verMatch = /version\s+([^\s]+)/i.exec(text);
    return {
      installed: true,
      binaryPath: cfBin,
      version: verMatch ? verMatch[1] : text.slice(0, 40),
    };
  } catch (err) {
    return {
      installed: false,
      binaryPath: null,
      version: null,
      error: String(err?.message || err),
    };
  }
}

export function probeSsh({ execFileFn = execFileSync } = {}) {
  try {
    execFileFn("ssh", ["-V"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { installed: true, version: "OpenSSH" };
  } catch (err) {
    const combined = `${err?.stderr || ""}${err?.stdout || ""}`.trim();
    if (/openssh/i.test(combined)) {
      return { installed: true, version: combined.split(/\r?\n/)[0].trim() };
    }
    return { installed: false, version: null };
  }
}

/**
 * AliDNS DoH resolver (inspired by Kestrel ingress.rs) to bypass local Clash/FlClash Fake-IP (198.18.0.0/15).
 */
export async function resolveRealIpv4ListDoh(host, { fetchFn = fetch, timeoutMs = 4000 } = {}) {
  const out = [];
  for (const server of ["https://223.5.5.5/resolve", "https://223.6.6.6/resolve"]) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetchFn(`${server}?name=${encodeURIComponent(host)}&type=A`, {
        headers: { accept: "application/dns-json, application/json" },
        signal: ac.signal,
      });
      if (!resp.ok) continue;
      const val = await resp.json().catch(() => null);
      const answers = Array.isArray(val?.Answer) ? val.Answer : [];
      for (const ans of answers) {
        const ip = String(ans?.data || "").trim();
        if (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && !isFakeIpV4(ip) && !out.includes(ip)) {
          out.push(ip);
        }
      }
      if (out.length > 0) break;
    } catch {
      // try next DoH server
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

function sendHttpsProbeOnce(urlStr, { overrideIp = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const t0 = Date.now();
    const req = https.request(
      {
        host: overrideIp || u.hostname,
        port: u.port ? Number(u.port) : 443,
        path: `${u.pathname || "/"}${u.search || ""}`,
        method: "GET",
        servername: u.hostname,
        headers: { host: u.host, accept: "application/json" },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode || 0, latencyMs: Math.max(1, Date.now() - t0) });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Probe public HTTPS endpoint while detecting & bypassing local Clash/FlClash Fake-IP (198.18.0.0/15).
 */
export async function probePublicUrl(urlStr, { dnsLookupFn = dnsLookup, fetchFn = fetch, sendHttpsFn = sendHttpsProbeOnce } = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr));
  } catch {
    return { url: String(urlStr || ""), ok: false, status: 0, latencyMs: 0, via: "invalid", fakeIpDetected: false, error: "Invalid URL" };
  }
  const host = parsed.hostname;
  let fakeIpDetected = false;
  try {
    const addrs = await dnsLookupFn(host, { all: true });
    fakeIpDetected = Array.isArray(addrs) && addrs.some((a) => a?.family === 4 && isFakeIpV4(a.address));
  } catch {}

  let firstErr = null;
  if (!fakeIpDetected) {
    try {
      const r = await sendHttpsFn(urlStr, { timeoutMs: 5000 });
      if (r.status >= 200 && r.status < 400) {
        return { url: urlStr, ok: true, status: r.status, latencyMs: r.latencyMs, via: "direct", fakeIpDetected: false, error: null };
      }
      firstErr = r.status === 530 ? "HTTP 530 (Cloudflare 隧道暂未连上)" : `HTTP ${r.status}`;
    } catch (e) {
      firstErr = String(e?.message || e);
    }
  }

  const realIps = await resolveRealIpv4ListDoh(host, { fetchFn });
  let lastRes = null;
  for (const ip of realIps) {
    try {
      const r = await sendHttpsFn(urlStr, { overrideIp: ip, timeoutMs: 5000 });
      const ok = r.status >= 200 && r.status < 400;
      const res = {
        url: urlStr,
        ok,
        status: r.status,
        latencyMs: r.latencyMs,
        via: `doh:${ip}`,
        fakeIpDetected,
        error: ok ? null : (r.status === 530 ? "HTTP 530 (Cloudflare 隧道未连上)" : `HTTP ${r.status}`),
      };
      if (ok) return res;
      lastRes = res;
    } catch (e) {
      lastRes = { url: urlStr, ok: false, status: 0, latencyMs: 0, via: `doh:${ip}`, fakeIpDetected, error: String(e?.message || e) };
    }
  }
  return lastRes || { url: urlStr, ok: false, status: 0, latencyMs: 0, via: "direct", fakeIpDetected, error: firstErr || "DoH resolution failed" };
}

export function createTransportManager({
  localPort = 4310,
  relayUrl = null,
  publicTunnelUrl = null,
  autoTunnel = false,
  autoHeal = true,
  healIntervalMs = 60_000,
  tailscaleServe = false,
  tailscaleServePort = 4310,
  cloudflaredQuick = false,
  cloudflaredProtocol = "auto",
  sshConfig = null,
  execFileFn = execFileSync,
  spawnFn = spawn,
  networkIfs = networkInterfaces,
  probePublicUrlFn = probePublicUrl,
} = {}) {
  let boundPort = Number(localPort) || 0;
  let serveStartedPort = null;
  let tailscaleServeWssUrl = null;
  let quickTunnelChild = null;
  let quickTunnelUrl = null;
  let quickTunnelProtocol = cloudflaredProtocol === "auto" ? null : cloudflaredProtocol;
  let quickTunnelError = null;
  let quickTunnelFailStreak = 0;
  let healCount = 0;
  const healsInHour = [];
  let lastHealAt = 0;
  let lastPublicProbes = [];
  let fakeIpDetected = false;
  let healTimer = null;
  let cfRestartTimer = null;
  let sshChild = null;
  let sshRunning = false;
  let stopping = false;
  let wantQuickTunnel = Boolean(cloudflaredQuick);
  let wantTailscaleServe = Boolean(tailscaleServe);

  function setLocalPort(port) {
    boundPort = Number(port) || boundPort;
  }

  function resolveInitialCfProtocol(addrs) {
    if (quickTunnelProtocol) return quickTunnelProtocol;
    if (cloudflaredProtocol && cloudflaredProtocol !== "auto") return cloudflaredProtocol;
    return addrs?.hasFakeIpTun ? "http2" : "quic";
  }

  function killQuickTunnel() {
    if (cfRestartTimer) {
      clearTimeout(cfRestartTimer);
      cfRestartTimer = null;
    }
    if (quickTunnelChild) {
      const old = quickTunnelChild;
      quickTunnelChild = null;
      try { old.kill("SIGTERM"); } catch {}
    }
    quickTunnelUrl = null;
  }

  async function spawnCloudflaredQuick(protocolOverride = null) {
    if (stopping || boundPort <= 0) return null;
    killQuickTunnel();
    const cf = probeCloudflared({ execFileFn });
    if (!cf.installed) {
      quickTunnelError = "未检测到 cloudflared（可安装后一键开启公网穿透）";
      return null;
    }
    const ifs = typeof networkIfs === "function" ? networkIfs() : networkIfs;
    const addrs = collectLocalAddresses(ifs);
    const proto = protocolOverride || resolveInitialCfProtocol(addrs);
    quickTunnelProtocol = proto;
    const cfBin = cf.binaryPath || "cloudflared";

    const tryOnce = (useProto) =>
      new Promise((resolve) => {
        const args = [
          "tunnel",
          "--no-autoupdate",
          "--protocol",
          useProto,
          "--url",
          `http://127.0.0.1:${boundPort}`,
        ];
        let child;
        try {
          child = spawnFn(cfBin, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        } catch (err) {
          quickTunnelError = String(err?.message || err);
          resolve(null);
          return;
        }
        quickTunnelChild = child;
        let resolved = false;
        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            try { child.kill("SIGTERM"); } catch {}
            if (quickTunnelChild === child) quickTunnelChild = null;
            resolve(null);
          }
        }, 12_000);
        timer.unref?.();

        const onData = (buf) => {
          const text = String(buf || "");
          const m = QUICK_TUNNEL_RE.exec(text);
          if (m && !resolved) {
            resolved = true;
            clearTimeout(timer);
            quickTunnelError = null;
            resolve(m[0].replace(/^https:/i, "wss:") + "/ws");
          }
        };
        child.stderr?.on("data", onData);
        child.stdout?.on("data", onData);
        child.once("exit", () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            if (quickTunnelChild === child) quickTunnelChild = null;
            resolve(null);
            return;
          }
          if (!stopping && quickTunnelChild === child) {
            quickTunnelChild = null;
            quickTunnelUrl = null;
            if (autoHeal && wantQuickTunnel) {
              const now = Date.now();
              while (healsInHour.length && now - healsInHour[0] > 3600_000) healsInHour.shift();
              if (healsInHour.length < 4) {
                healsInHour.push(now);
                healCount += 1;
                lastHealAt = now;
                const flipped = nextFailoverProtocol(quickTunnelProtocol);
                cfRestartTimer = setTimeout(() => {
                  cfRestartTimer = null;
                  void spawnCloudflaredQuick(flipped);
                }, 2500);
                cfRestartTimer.unref?.();
              }
            }
          }
        });
      });

    let url = await tryOnce(proto);
    if (!url && !stopping) {
      const flipped = nextFailoverProtocol(proto);
      quickTunnelProtocol = flipped;
      url = await tryOnce(flipped);
    }
    if (url) {
      quickTunnelUrl = url;
      quickTunnelError = null;
      quickTunnelFailStreak = 0;
    } else {
      quickTunnelError = `Cloudflare 隧道拉起超时（已尝试 ${proto} 与 ${nextFailoverProtocol(proto)}）`;
    }
    return url;
  }

  function startTailscaleServeIfReady() {
    if (stopping || boundPort <= 0) return null;
    const ts = probeTailscale({ execFileFn });
    const tsBin = ts.binaryPath || "tailscale";
    const port = assertPort(tailscaleServePort || ts.suggestedServePort, "tailscaleServePort");
    if (!ts.running || !ts.dnsName) return null;
    if (ts.occupiedServePorts.includes(port) && serveStartedPort !== port) {
      const altPort = assertPort(ts.suggestedServePort, "suggestedServePort");
      if (ts.occupiedServePorts.includes(altPort)) return null;
      try {
        execFileFn(
          tsBin,
          ["serve", "--bg", `--https=${altPort}`, `http://127.0.0.1:${boundPort}`],
          { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] },
        );
        serveStartedPort = altPort;
        tailscaleServeWssUrl = `wss://${ts.dnsName}:${altPort}/ws`;
        return tailscaleServeWssUrl;
      } catch {
        return null;
      }
    }
    try {
      execFileFn(
        tsBin,
        ["serve", "--bg", `--https=${port}`, `http://127.0.0.1:${boundPort}`],
        { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] },
      );
      serveStartedPort = port;
      tailscaleServeWssUrl = `wss://${ts.dnsName}:${port}/ws`;
      return tailscaleServeWssUrl;
    } catch {
      return null;
    }
  }

  async function probePublicHealth() {
    const probes = [];
    const targets = [];
    if (publicTunnelUrl) targets.push({ track: "cloudflared-named", wsUrl: publicTunnelUrl });
    if (quickTunnelUrl) targets.push({ track: "cloudflared-quick", wsUrl: quickTunnelUrl });
    if (tailscaleServeWssUrl) targets.push({ track: "tailscale-serve", wsUrl: tailscaleServeWssUrl });

    for (const t of targets) {
      const httpUrl = t.wsUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/ws$/i, "") + "/livez";
      const res = await probePublicUrlFn(httpUrl);
      if (res.fakeIpDetected) fakeIpDetected = true;
      probes.push({ track: t.track, ...res });
    }
    lastPublicProbes = probes;

    const cfProbe = probes.find((p) => p.track === "cloudflared-quick");
    if (cfProbe) {
      if (cfProbe.ok) {
        quickTunnelFailStreak = 0;
        quickTunnelError = null;
      } else {
        quickTunnelFailStreak += 1;
        quickTunnelError = cfProbe.error || "公网探针失败";
        if (autoHeal && wantQuickTunnel && quickTunnelFailStreak >= 2) {
          const now = Date.now();
          while (healsInHour.length && now - healsInHour[0] > 3600_000) healsInHour.shift();
          if (healsInHour.length < 4) {
            healsInHour.push(now);
            healCount += 1;
            lastHealAt = now;
            quickTunnelFailStreak = 0;
            const flipped = nextFailoverProtocol(quickTunnelProtocol);
            await spawnCloudflaredQuick(flipped);
          }
        }
      }
    }
    return {
      ok: true,
      probes,
      fakeIpDetected,
      healCount,
      lastHealAt,
      transportStatus: getSanitizedStatus(),
    };
  }

  async function healNow() {
    const now = Date.now();
    const actions = [];
    if (wantTailscaleServe || autoTunnel) {
      const tsUrl = startTailscaleServeIfReady();
      actions.push({ track: "tailscale-serve", ok: Boolean(tsUrl), url: tsUrl });
    }
    if (wantQuickTunnel || autoTunnel) {
      wantQuickTunnel = true;
      const flipped = nextFailoverProtocol(quickTunnelProtocol);
      const cfUrl = await spawnCloudflaredQuick(flipped);
      healCount += 1;
      lastHealAt = now;
      actions.push({ track: "cloudflared-quick", ok: Boolean(cfUrl), protocol: quickTunnelProtocol, url: cfUrl, error: quickTunnelError });
    }
    const probeReport = await probePublicHealth();
    return {
      ok: true,
      healedAt: now,
      actions,
      ...probeReport,
    };
  }

  function probe() {
    const ifs = typeof networkIfs === "function" ? networkIfs() : networkIfs;
    const addrs = collectLocalAddresses(ifs);
    const tailscale = probeTailscale({ execFileFn });
    const cloudflared = probeCloudflared({ execFileFn });
    const ssh = probeSsh({ execFileFn });

    const portForUrls = boundPort || 4310;
    const lanForDial = addrs.physicalLan.length > 0 ? addrs.physicalLan : addrs.lan;
    const previewCandidates = [
      ...lanForDial.map((ip) => `ws://${ip}:${portForUrls}/ws`),
      ...(tailscale.dnsName && tailscaleServeWssUrl ? [tailscaleServeWssUrl] : []),
      ...addrs.tailscaleDirect.map((ip) => `ws://${ip}:${portForUrls}/ws`),
      ...(publicTunnelUrl ? [publicTunnelUrl] : []),
      ...(quickTunnelUrl ? [quickTunnelUrl] : []),
      ...(relayUrl ? [relayUrl] : []),
    ];

    return {
      tracks: {
        lan: {
          available: lanForDial.length > 0,
          ips: lanForDial,
          virtualIps: addrs.virtualLan,
          hasFakeIpTun: addrs.hasFakeIpTun,
          ignoredVirtualCount: addrs.ignored.length + addrs.virtualLan.length,
        },
        tailscale: {
          ...tailscale,
          directIps: addrs.tailscaleDirect,
          serveActiveUrl: tailscaleServeWssUrl,
        },
        cloudflared: {
          ...cloudflared,
          protocol: quickTunnelProtocol,
          publicTunnelUrl: publicTunnelUrl || null,
          quickTunnelUrl: quickTunnelUrl || null,
          lastError: quickTunnelError,
        },
        relay: {
          configured: Boolean(relayUrl),
          url: relayUrl || null,
          weixinCompatible: Boolean(relayUrl && String(relayUrl).startsWith("wss://") && !isTailscaleHost(relayUrl)),
        },
        ssh: {
          ...ssh,
          configured: Boolean(sshConfig?.target),
          running: sshRunning,
          remotePort: sshConfig?.remotePort ?? null,
        },
      },
      autoHeal: {
        enabled: Boolean(autoHeal),
        healCount,
        lastHealAt,
        fakeIpDetected: fakeIpDetected || addrs.hasFakeIpTun,
        lastProbes: lastPublicProbes,
      },
      candidates: orderCandidates(previewCandidates).primary.map((c) => c.url),
    };
  }

  async function start() {
    stopping = false;

    if (autoTunnel) {
      wantTailscaleServe = true;
      wantQuickTunnel = true;
    }

    if (wantTailscaleServe && boundPort > 0) {
      startTailscaleServeIfReady();
    }

    if (wantQuickTunnel && boundPort > 0) {
      await spawnCloudflaredQuick();
    }

    if (sshConfig?.target && boundPort > 0) {
      const args = buildSshReverseArgs({
        localPort: boundPort,
        remotePort: sshConfig.remotePort || boundPort,
        bindHost: sshConfig.bindHost || "127.0.0.1",
        target: sshConfig.target,
        identityFile: sshConfig.identityFile || "",
        port: sshConfig.port,
      });
      const spawnSsh = () => {
        if (stopping) return;
        const child = spawnFn("ssh", args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        sshChild = child;
        sshRunning = true;
        child.once("exit", () => {
          sshRunning = false;
          if (!stopping && sshConfig.autoReconnect !== false) {
            setTimeout(spawnSsh, 3000).unref?.();
          }
        });
      };
      spawnSsh();
    }

    if (autoHeal && (wantQuickTunnel || publicTunnelUrl || tailscaleServeWssUrl) && healIntervalMs > 0) {
      clearInterval(healTimer);
      healTimer = setInterval(() => {
        if (!stopping) void probePublicHealth();
      }, Math.max(15_000, healIntervalMs));
      healTimer.unref?.();
    }

    return getSanitizedStatus();
  }

  function getCandidates() {
    const ifs = typeof networkIfs === "function" ? networkIfs() : networkIfs;
    const addrs = collectLocalAddresses(ifs);
    const port = boundPort || 4310;
    const lanForDial = addrs.physicalLan.length > 0 ? addrs.physicalLan : addrs.lan;
    const raw = [
      ...lanForDial.map((ip) => `ws://${ip}:${port}/ws`),
      ...(tailscaleServeWssUrl ? [tailscaleServeWssUrl] : []),
      ...addrs.tailscaleDirect.map((ip) => `ws://${ip}:${port}/ws`),
      ...(publicTunnelUrl ? [publicTunnelUrl] : []),
      ...(quickTunnelUrl ? [quickTunnelUrl] : []),
      ...(relayUrl ? [relayUrl] : []),
      `ws://127.0.0.1:${port}/ws`,
    ];
    const seen = new Set();
    const unique = [];
    for (const u of raw) {
      if (!u || seen.has(u)) continue;
      seen.add(u);
      unique.push(u);
    }
    const ordered = orderCandidates(unique);
    return [
      ...ordered.primary.map((c) => c.url),
      ...ordered.lastResort.map((c) => c.url),
    ];
  }

  function getCandidateDetails() {
    return getCandidates().map((u) => classifyCandidate(u));
  }

  function getSanitizedStatus() {
    const candidates = getCandidates();
    return {
      localPort: boundPort,
      tracks: {
        lan: candidates.some((u) => classifyCandidate(u).track === "lan"),
        tailscaleDirect: candidates.some((u) => classifyCandidate(u).track === "tailscale" && u.startsWith("ws://")),
        tailscaleServe: Boolean(tailscaleServeWssUrl),
        cloudflared: Boolean(publicTunnelUrl || quickTunnelUrl),
        relay: Boolean(relayUrl),
        ssh: sshRunning,
      },
      autoHeal: {
        enabled: Boolean(autoHeal),
        protocol: quickTunnelProtocol,
        healCount,
        lastHealAt,
        fakeIpDetected,
        lastError: quickTunnelError,
        lastProbes: lastPublicProbes,
      },
      candidates: getCandidateDetails(),
    };
  }

  async function stop() {
    stopping = true;
    clearInterval(healTimer);
    healTimer = null;
    if (serveStartedPort !== null) {
      const tsBin = execFileFn === execFileSync ? findTailscaleBin() : "tailscale";
      try {
        execFileFn(
          tsBin,
          ["serve", `--https=${serveStartedPort}`, "off"],
          { encoding: "utf8", timeout: 4000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch {
        // Ignore teardown failures on exit
      }
      serveStartedPort = null;
      tailscaleServeWssUrl = null;
    }
    killQuickTunnel();
    if (sshChild) {
      try { sshChild.kill("SIGTERM"); } catch {}
      sshChild = null;
      sshRunning = false;
    }
  }

  return {
    setLocalPort,
    probe,
    probePublicHealth,
    healNow,
    start,
    stop,
    getCandidates,
    getCandidateDetails,
    getSanitizedStatus,
  };
}
