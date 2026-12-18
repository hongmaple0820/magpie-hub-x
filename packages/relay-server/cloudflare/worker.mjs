// Cloudflare Workers + Durable Objects 零知识 E2EE 盲转中继（兼容微信小程序合法 WSS 域名）。
export class RelayRoom {
  constructor(state) {
    this.state = state;
    this.hostSocket = null;
    this.hostPubKey = null;
    this.clients = new Map(); // spliceId -> WebSocket
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/online") {
      return Response.json({ ok: true, online: Boolean(this.hostSocket) });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }
    if (msg.type === "host.register") {
      if (this.hostSocket && this.hostSocket !== ws) {
        try { this.hostSocket.close(1001, "Superseded"); } catch {}
      }
      this.hostSocket = ws;
      this.hostPubKey = String(msg.hostPubKey || "");
      ws.serializeAttachment({ role: "host", hostId: msg.hostId });
      ws.send(JSON.stringify({ type: "host.registered", hostId: msg.hostId }));
      return;
    }
    if (msg.type === "client.connect") {
      if (!this.hostSocket) {
        ws.send(JSON.stringify({ type: "client.error", code: "HOST_OFFLINE" }));
        ws.close(4003, "Host offline");
        return;
      }
      const spliceId = "sp_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      this.clients.set(spliceId, ws);
      ws.serializeAttachment({ role: "client", spliceId });
      this.hostSocket.send(JSON.stringify({ type: "splice.opened", spliceId, clientId: msg.clientId || "anon" }));
      ws.send(JSON.stringify({ type: "client.connected", spliceId, hostId: msg.hostId, hostPubKey: this.hostPubKey, state: "spliced" }));
      return;
    }
    if (msg.type === "splice.frame" && typeof msg.data === "string") {
      const meta = ws.deserializeAttachment?.() || {};
      if (meta.role === "client") {
        this.hostSocket?.send(JSON.stringify({ type: "splice.frame", spliceId: meta.spliceId, data: msg.data }));
      } else if (meta.role === "host" && msg.spliceId) {
        this.clients.get(msg.spliceId)?.send(JSON.stringify({ type: "splice.frame", spliceId: msg.spliceId, data: msg.data }));
      }
    }
  }

  webSocketClose(ws) {
    const meta = ws.deserializeAttachment?.() || {};
    if (meta.role === "host" && this.hostSocket === ws) {
      this.hostSocket = null;
      for (const [sid, cws] of this.clients.entries()) {
        try { cws.send(JSON.stringify({ type: "splice.closed", spliceId: sid, reason: "host-disconnected" })); } catch {}
      }
      this.clients.clear();
    } else if (meta.role === "client" && meta.spliceId) {
      this.clients.delete(meta.spliceId);
      try { this.hostSocket?.send(JSON.stringify({ type: "splice.closed", spliceId: meta.spliceId, reason: "client-disconnected" })); } catch {}
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, mode: "cloudflare-durable-object" });
    }
    const hostId = url.searchParams.get("hostId") || "default";
    const id = env.RELAY_ROOM.idFromName(hostId);
    return env.RELAY_ROOM.get(id).fetch(request);
  },
};
