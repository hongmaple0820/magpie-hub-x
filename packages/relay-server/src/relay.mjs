import http from "node:http";
import { randomUUID } from "node:crypto";
import {
  CLOSE_CODES,
  MAX_FRAME_BYTES,
  SPLICE_FORWARD_TRANSITIONS,
  SPLICE_STATE,
  createMinimalWsServer,
} from "../../protocol/src/index.mjs";

function canAdvance(from, to) {
  return (SPLICE_FORWARD_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Zero-Knowledge E2EE Blind Relay Server.
 * - Hosts maintain an outbound WS to /v1/link and register their hostId + hostPubKey.
 * - Clients connect to /v1/link, specify target hostId, and get paired into a spliceId.
 * - All post-splice payloads are forwarded verbatim as opaque strings/buffers.
 * - Zero plaintext messages, secrets, or notification contents are ever logged.
 */
export function createRelayServer({
  host = "127.0.0.1",
  port = 0,
  maxSockets = 1024,
  maxFrameBytes = MAX_FRAME_BYTES,
  maxPerIp = 64,
  onRawTrafficSpy = null,
} = {}) {
  const hosts = new Map(); // hostId -> { ws, hostId, hostPubKey, connectedAt, splices: Set<string> }
  const splices = new Map(); // spliceId -> { spliceId, state, hostWs, clientWs, hostId, clientId }
  const ipCounts = new Map();
  let stats = { totalConnections: 0, totalSplices: 0, forwardedFrames: 0, forwardedBytes: 0 };

  const httpServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, hosts: hosts.size, activeSplices: splices.size, stats }));
      return;
    }
    const onlineMatch = /^\/v1\/hosts\/([^/]+)\/online$/.exec(reqUrl.pathname);
    if (req.method === "GET" && onlineMatch) {
      const targetId = decodeURIComponent(onlineMatch[1]);
      const h = hosts.get(targetId);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, hostId: targetId, online: Boolean(h && h.ws.readyState === 1) }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  function teardownSplice(spliceId, reason = "closed") {
    const sp = splices.get(spliceId);
    if (!sp) return;
    sp.state = SPLICE_STATE.TEARDOWN;
    splices.delete(spliceId);
    hosts.get(sp.hostId)?.splices.delete(spliceId);
    const notice = JSON.stringify({ type: "splice.closed", spliceId, reason });
    try { if (sp.hostWs?.readyState === 1) sp.hostWs.send(notice); } catch {}
    try { if (sp.clientWs?.readyState === 1) sp.clientWs.send(notice); } catch {}
  }

  const wss = createMinimalWsServer(httpServer, {
    path: "/v1/link",
    maxPayloadBytes: maxFrameBytes,
    onConnection(ws, req) {
      if (wss.clients.size > maxSockets) {
        ws.close(CLOSE_CODES.POLICY_VIOLATION, "Relay socket limit reached");
        return;
      }
      const ip = String(req.socket?.remoteAddress || "unknown");
      const ipCount = (ipCounts.get(ip) ?? 0) + 1;
      if (ipCount > maxPerIp) {
        ws.close(CLOSE_CODES.POLICY_VIOLATION, "Too many sockets from address");
        return;
      }
      ipCounts.set(ip, ipCount);
      stats.totalConnections += 1;

      let role = null; // "host" | "client"
      let boundHostId = null;
      let boundSpliceId = null;

      const sendJson = (obj) => ws.send(JSON.stringify(obj));

      ws.on("message", (rawData, isBinary) => {
        if (onRawTrafficSpy) {
          onRawTrafficSpy({ role, isBinary, raw: rawData });
        }
        if (isBinary) {
          // Binary frames are only valid on an active client splice; host uses splice envelope
          if (role === "client" && boundSpliceId) {
            const sp = splices.get(boundSpliceId);
            if (sp && sp.hostWs?.readyState === 1) {
              stats.forwardedFrames += 1;
              stats.forwardedBytes += rawData.length;
              sp.hostWs.send(JSON.stringify({
                type: "splice.frame",
                spliceId: boundSpliceId,
                data: Buffer.from(rawData).toString("base64url"),
              }));
            }
          }
          return;
        }

        let msg;
        try {
          msg = JSON.parse(rawData);
        } catch {
          ws.close(CLOSE_CODES.PROTOCOL_ERROR, "Malformed JSON frame");
          return;
        }
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "ping") {
          sendJson({ type: "pong", ts: Date.now() });
          return;
        }

        if (msg.type === "host.register") {
          const hostId = String(msg.hostId || "").trim();
          const hostPubKey = String(msg.hostPubKey || "").trim();
          if (!hostId || !hostPubKey) {
            ws.close(CLOSE_CODES.PROTOCOL_ERROR, "host.register requires hostId and hostPubKey");
            return;
          }
          const prev = hosts.get(hostId);
          if (prev && prev.ws !== ws) {
            for (const sid of [...prev.splices]) teardownSplice(sid, "host-replaced");
            try { prev.ws.close(CLOSE_CODES.GOING_AWAY, "Superseded by new host connection"); } catch {}
          }
          role = "host";
          boundHostId = hostId;
          hosts.set(hostId, { ws, hostId, hostPubKey, connectedAt: Date.now(), splices: new Set() });
          sendJson({ type: "host.registered", hostId, ts: Date.now() });
          return;
        }

        if (msg.type === "client.connect") {
          const targetHostId = String(msg.hostId || "").trim();
          const clientId = String(msg.clientId || "anon").trim();
          const hostEntry = hosts.get(targetHostId);
          if (!hostEntry || hostEntry.ws.readyState !== 1) {
            sendJson({ type: "client.error", code: "HOST_OFFLINE", hostId: targetHostId });
            ws.close(CLOSE_CODES.HOST_OFFLINE, "Target host offline");
            return;
          }
          role = "client";
          boundHostId = targetHostId;
          const spliceId = "sp_" + randomUUID().replace(/-/g, "").slice(0, 16);
          boundSpliceId = spliceId;
          const sp = {
            spliceId,
            state: SPLICE_STATE.PRE_AUTH_ADMITTED,
            hostWs: hostEntry.ws,
            clientWs: ws,
            hostId: targetHostId,
            clientId,
          };
          if (canAdvance(sp.state, SPLICE_STATE.HOST_ATTACHED)) sp.state = SPLICE_STATE.HOST_ATTACHED;
          if (canAdvance(sp.state, SPLICE_STATE.SPLICED)) sp.state = SPLICE_STATE.SPLICED;
          splices.set(spliceId, sp);
          hostEntry.splices.add(spliceId);
          stats.totalSplices += 1;

          hostEntry.ws.send(JSON.stringify({ type: "splice.opened", spliceId, clientId }));
          sendJson({
            type: "client.connected",
            spliceId,
            hostId: targetHostId,
            hostPubKey: hostEntry.hostPubKey,
            state: sp.state,
          });
          return;
        }

        if (msg.type === "splice.frame") {
          const sid = String(msg.spliceId || boundSpliceId || "");
          const sp = splices.get(sid);
          if (!sp) return;
          if (typeof msg.data !== "string") return;
          if (Buffer.byteLength(msg.data, "utf8") > maxFrameBytes) {
            ws.close(CLOSE_CODES.MESSAGE_TOO_BIG, "Frame too big");
            return;
          }
          stats.forwardedFrames += 1;
          stats.forwardedBytes += msg.data.length;
          if (role === "client" && ws === sp.clientWs && sp.hostWs.readyState === 1) {
            sp.hostWs.send(JSON.stringify({ type: "splice.frame", spliceId: sid, data: msg.data }));
          } else if (role === "host" && ws === sp.hostWs && sp.clientWs.readyState === 1) {
            sp.clientWs.send(JSON.stringify({ type: "splice.frame", spliceId: sid, data: msg.data }));
          }
          return;
        }
      });

      ws.on("close", () => {
        const cur = (ipCounts.get(ip) ?? 1) - 1;
        if (cur <= 0) ipCounts.delete(ip);
        else ipCounts.set(ip, cur);

        if (role === "host" && boundHostId) {
          const entry = hosts.get(boundHostId);
          if (entry && entry.ws === ws) {
            for (const sid of [...entry.splices]) teardownSplice(sid, "host-disconnected");
            hosts.delete(boundHostId);
          }
        } else if (role === "client" && boundSpliceId) {
          teardownSplice(boundSpliceId, "client-disconnected");
        }
      });
    },
  });

  return {
    httpServer,
    wss,
    getStats: () => ({ ...stats, hosts: hosts.size, activeSplices: splices.size }),
    async start() {
      await new Promise((resolve) => httpServer.listen(port, host, resolve));
      const addr = httpServer.address();
      return { host: addr.address, port: addr.port, wsUrl: `ws://${addr.address}:${addr.port}/v1/link` };
    },
    async stop() {
      wss.dispose();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
