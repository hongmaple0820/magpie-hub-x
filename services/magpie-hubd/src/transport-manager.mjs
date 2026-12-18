import { execFileSync, spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { classifyCandidate, isTailscaleHost, orderCandidates } from "../../../packages/protocol/src/index.mjs";

const TAILSCALE_CGNAT_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const RFC1918_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const TUN_BENCHMARK_RE = /^198\.(?:18|19)\./;
const LINK_LOCAL_RE = /^169\.254\./;
const VIRTUAL_IFACE_RE = /(?:vethernet|wsl|hyper-v|clash|flclash|meta|mihomo|docker|vmware|virtualbox|vbox|loopback|tun|tap)/i;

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
  for (const entry of lanEntries) {
    if (!lan.includes(entry.ip)) lan.push(entry.ip);
  }

  return { lan, tailscaleDirect, ignored, lanDetails: lanEntries };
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
  try {
    const raw = execFileFn("tailscale", ["status", "--json"], {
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
      serveStatusText = execFileFn("tailscale", ["serve", "status"], {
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
  try {
    const out = execFileFn("cloudflared", ["--version"], {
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
      version: verMatch ? verMatch[1] : text.slice(0, 40),
    };
  } catch (err) {
    return {
      installed: false,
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

export function createTransportManager({
  localPort = 4310,
  relayUrl = null,
  publicTunnelUrl = null,
  tailscaleServe = false,
  tailscaleServePort = 4310,
  cloudflaredQuick = false,
  sshConfig = null,
  execFileFn = execFileSync,
  spawnFn = spawn,
  networkIfs = networkInterfaces,
} = {}) {
  let boundPort = Number(localPort) || 0;
  let serveStartedPort = null;
  let tailscaleServeWssUrl = null;
  let quickTunnelChild = null;
  let quickTunnelUrl = null;
  let sshChild = null;
  let sshRunning = false;
  let stopping = false;

  function setLocalPort(port) {
    boundPort = Number(port) || boundPort;
  }

  function probe() {
    const ifs = typeof networkIfs === "function" ? networkIfs() : networkIfs;
    const addrs = collectLocalAddresses(ifs);
    const tailscale = probeTailscale({ execFileFn });
    const cloudflared = probeCloudflared({ execFileFn });
    const ssh = probeSsh({ execFileFn });

    const portForUrls = boundPort || 4310;
    const previewCandidates = [
      ...addrs.lan.map((ip) => `ws://${ip}:${portForUrls}/ws`),
      ...(tailscale.dnsName && tailscaleServeWssUrl ? [tailscaleServeWssUrl] : []),
      ...addrs.tailscaleDirect.map((ip) => `ws://${ip}:${portForUrls}/ws`),
      ...(publicTunnelUrl ? [publicTunnelUrl] : []),
      ...(quickTunnelUrl ? [quickTunnelUrl] : []),
      ...(relayUrl ? [relayUrl] : []),
    ];

    return {
      tracks: {
        lan: {
          available: addrs.lan.length > 0,
          ips: addrs.lan,
          ignoredVirtualCount: addrs.ignored.length,
        },
        tailscale: {
          ...tailscale,
          directIps: addrs.tailscaleDirect,
          serveActiveUrl: tailscaleServeWssUrl,
        },
        cloudflared: {
          ...cloudflared,
          publicTunnelUrl: publicTunnelUrl || null,
          quickTunnelUrl: quickTunnelUrl || null,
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
      candidates: orderCandidates(previewCandidates).primary.map((c) => c.url),
    };
  }

  async function start() {
    stopping = false;

    if (tailscaleServe && boundPort > 0) {
      const ts = probeTailscale({ execFileFn });
      const port = assertPort(tailscaleServePort || ts.suggestedServePort, "tailscaleServePort");
      if (ts.running && ts.dnsName && !ts.occupiedServePorts.includes(port)) {
        execFileFn(
          "tailscale",
          ["serve", "--bg", `--https=${port}`, `http://127.0.0.1:${boundPort}`],
          { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] },
        );
        serveStartedPort = port;
        tailscaleServeWssUrl = `wss://${ts.dnsName}:${port}/ws`;
      }
    }

    if (cloudflaredQuick && boundPort > 0) {
      quickTunnelUrl = await new Promise((resolve) => {
        const child = spawnFn(
          "cloudflared",
          ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${boundPort}`],
          { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );
        quickTunnelChild = child;
        let resolved = false;
        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            resolve(null);
          }
        }, 10_000);
        timer.unref?.();

        const onData = (buf) => {
          const text = String(buf || "");
          const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
          if (m && !resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve(m[0].replace(/^https:/i, "wss:") + "/ws");
          }
        };
        child.stderr?.on("data", onData);
        child.stdout?.on("data", onData);
        child.once("exit", () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve(null);
          }
        });
      });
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

    return getSanitizedStatus();
  }

  function getCandidates() {
    const ifs = typeof networkIfs === "function" ? networkIfs() : networkIfs;
    const addrs = collectLocalAddresses(ifs);
    const port = boundPort || 4310;
    const raw = [
      ...addrs.lan.map((ip) => `ws://${ip}:${port}/ws`),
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
      candidates: getCandidateDetails(),
    };
  }

  async function stop() {
    stopping = true;
    if (serveStartedPort !== null) {
      try {
        execFileFn(
          "tailscale",
          ["serve", `--https=${serveStartedPort}`, "off"],
          { encoding: "utf8", timeout: 4000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch {
        // Ignore teardown failures on exit
      }
      serveStartedPort = null;
      tailscaleServeWssUrl = null;
    }
    if (quickTunnelChild) {
      try { quickTunnelChild.kill("SIGTERM"); } catch {}
      quickTunnelChild = null;
      quickTunnelUrl = null;
    }
    if (sshChild) {
      try { sshChild.kill("SIGTERM"); } catch {}
      sshChild = null;
      sshRunning = false;
    }
  }

  return {
    setLocalPort,
    probe,
    start,
    stop,
    getCandidates,
    getCandidateDetails,
    getSanitizedStatus,
  };
}
