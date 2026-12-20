const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const TAILSCALE_CGNAT_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const TAILSCALE_IPV6_RE = /^fd7a:115c:a1e0:/i;
const TAILSCALE_DNS_RE = /(?:^|\.)ts\.net$/i;
const RFC1918_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export const TRACK_PRIORITY = Object.freeze({
  lan: 10,
  tailscale: 20,
  tunnel: 30,
  relay: 40,
  unknown: 50,
  loopback: 90,
});

function extractHostAndPath(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    return {
      ok: true,
      protocol: u.protocol,
      host,
      pathname: u.pathname || "/",
    };
  } catch {
    return { ok: false, protocol: "", host: "", pathname: "/" };
  }
}

export function isTailscaleHost(host) {
  if (!host) return false;
  return (
    TAILSCALE_DNS_RE.test(host) ||
    (IPV4_RE.test(host) && TAILSCALE_CGNAT_RE.test(host)) ||
    TAILSCALE_IPV6_RE.test(host)
  );
}

/**
 * Classify a WebSocket candidate endpoint into one of the 5 NAT traversal tracks.
 */
export function classifyCandidate(rawUrl) {
  const url = String(rawUrl || "").trim();
  const parsed = extractHostAndPath(url);
  if (!parsed.ok || (parsed.protocol !== "ws:" && parsed.protocol !== "wss:")) {
    return { url, track: "unknown", priority: TRACK_PRIORITY.unknown, secure: false, weixinEligible: false };
  }

  const secure = parsed.protocol === "wss:";
  const isIp = IPV4_RE.test(parsed.host) || parsed.host.includes(":");
  const isRelayPath = parsed.pathname.includes("/v1/link");

  if (LOOPBACK_HOSTS.has(parsed.host)) {
    return { url, track: "loopback", priority: TRACK_PRIORITY.loopback, secure, weixinEligible: false };
  }

  if (isRelayPath) {
    const weixinEligible = secure && !isIp && !TAILSCALE_DNS_RE.test(parsed.host);
    return { url, track: "relay", priority: TRACK_PRIORITY.relay, secure, weixinEligible };
  }

  if (isTailscaleHost(parsed.host)) {
    return { url, track: "tailscale", priority: TRACK_PRIORITY.tailscale, secure, weixinEligible: false };
  }

  if (RFC1918_RE.test(parsed.host)) {
    return { url, track: "lan", priority: TRACK_PRIORITY.lan, secure, weixinEligible: false };
  }

  if (secure) {
    const isQuickTryCf = parsed.host.endsWith(".trycloudflare.com");
    return {
      url,
      track: "tunnel",
      priority: TRACK_PRIORITY.tunnel,
      secure: true,
      weixinEligible: !isIp && !isQuickTryCf,
    };
  }

  return { url, track: "unknown", priority: TRACK_PRIORITY.unknown, secure, weixinEligible: false };
}

/**
 * Order and filter candidate endpoints per target platform.
 * Loopback addresses are separated into `lastResort` unless `allowLoopback` is set,
 * avoiding slow wasted dials on physical phones while keeping simulator fallback intact.
 */
export function orderCandidates(
  urls,
  {
    platform = "app",
    allowLoopback = false,
    mpEnvVersion = "release",
    allowWeixinLocalDevFallback = false,
  } = {},
) {
  const seen = new Set();
  const classified = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    const u = String(raw || "").trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    classified.push(classifyCandidate(u));
  }

  let filtered = classified;
  if (platform === "mp-weixin") {
    const eligible = classified.filter((c) => c.weixinEligible);
    if (eligible.length > 0) {
      filtered = eligible;
    } else if (mpEnvVersion === "develop" && allowWeixinLocalDevFallback === true) {
      filtered = classified.filter((c) => {
        const low = c.url.toLowerCase();
        return low.startsWith("ws://") || low.startsWith("wss://");
      });
    } else {
      filtered = classified.filter((c) => c.weixinEligible);
    }
  }

  const primary = [];
  const lastResort = [];
  for (const item of filtered) {
    if (item.track === "loopback" && !allowLoopback) {
      lastResort.push(item);
    } else {
      primary.push(item);
    }
  }

  primary.sort((a, b) => a.priority - b.priority);
  return { primary, lastResort };
}

/**
 * Orca-inspired concurrent candidate racing:
 * - Dials all primary candidates simultaneously.
 * - Uses queueMicrotask tie-breaking so lower-priority-number tracks (LAN < Tailscale < Tunnel < Relay)
 *   deterministically win exact ties, closing all losing sockets immediately.
 * - Surfaces fatal auth rejections rather than masking them behind generic network timeouts.
 */
export async function raceCandidates(
  urlsOrPlan,
  dialFn,
  { timeoutMs = 6000, allowLoopbackLastResort = false, isFatalAuthError } = {},
) {
  const plan = Array.isArray(urlsOrPlan)
    ? orderCandidates(urlsOrPlan)
    : urlsOrPlan && Array.isArray(urlsOrPlan.primary)
      ? urlsOrPlan
      : { primary: [], lastResort: [] };

  const runBatch = (candidates) =>
    new Promise((resolve, reject) => {
      if (!candidates.length) {
        reject(new Error("No dialable candidate endpoints"));
        return;
      }

      const successes = [];
      const activeHandles = new Set();
      let failures = 0;
      let fatalAuthError = null;
      let settled = false;
      let pickQueued = false;

      const finishRejectIfAllFailed = () => {
        if (!settled && failures === candidates.length && successes.length === 0) {
          settled = true;
          clearTimeout(timer);
          reject(fatalAuthError || new Error("All candidate endpoints failed"));
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        for (const h of activeHandles) {
          try { h?.close?.(); } catch {}
        }
        reject(fatalAuthError || new Error(`Candidate race timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const pickWinner = () => {
        if (settled || successes.length === 0) return;
        settled = true;
        clearTimeout(timer);
        successes.sort((a, b) => a.candidate.priority - b.candidate.priority);
        const winner = successes[0];
        for (const h of activeHandles) {
          if (h !== winner.handle) {
            try { h?.close?.(); } catch {}
          }
        }
        resolve(winner);
      };

      for (const candidate of candidates) {
        Promise.resolve()
          .then(() => dialFn(candidate))
          .then(
            (handle) => {
              if (settled) {
                try { handle?.close?.(); } catch {}
                return;
              }
              activeHandles.add(handle);
              successes.push({ candidate, handle });
              if (!pickQueued) {
                pickQueued = true;
                queueMicrotask(pickWinner);
              }
            },
            (err) => {
              failures += 1;
              if (!fatalAuthError && typeof isFatalAuthError === "function" && isFatalAuthError(err)) {
                fatalAuthError = err;
              }
              finishRejectIfAllFailed();
            },
          );
      }
    });

  try {
    return await runBatch(plan.primary);
  } catch (err) {
    if (!allowLoopbackLastResort || !plan.lastResort?.length || isFatalAuthError?.(err)) {
      throw err;
    }
    return await runBatch(plan.lastResort);
  }
}
