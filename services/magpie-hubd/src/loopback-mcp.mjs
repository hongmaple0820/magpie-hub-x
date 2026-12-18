import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const TOOLS = Object.freeze([
  {
    name: "post_to_group",
    description: "Post a message to a Magpie Hub group chat room (visible / invite / call).",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string" },
        botId: { type: "string" },
        mode: { type: "string", enum: ["visible", "invite", "call"] },
        text: { type: "string" },
      },
      required: ["groupId", "botId", "mode", "text"],
    },
  },
  {
    name: "delegate_work",
    description: "Delegate work to peer bots in the same group with cycle & stall protection.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string" },
        fromBotId: { type: "string" },
        toBotIds: { type: "array", items: { type: "string" } },
        goal: { type: "string" },
        stateHash: { type: "string" },
      },
      required: ["groupId", "fromBotId", "toBotIds", "goal"],
    },
  },
  {
    name: "settle_work",
    description: "Settle an assigned collaborative work item with a summary.",
    inputSchema: {
      type: "object",
      properties: {
        workId: { type: "string" },
        botId: { type: "string" },
        summary: { type: "string" },
      },
      required: ["workId", "botId", "summary"],
    },
  },
]);

function safeBearerMatch(authHeader, expectedToken) {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || "").trim());
  if (!m) return false;
  const actual = Buffer.from(m[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * Per-daemon loopback HTTP JSON-RPC 2.0 MCP server giving spawned CLI bots
 * safe, authenticated access to multi-bot group collaboration tools.
 */
export function createLoopbackMcpServer({ botGroup, onEvent } = {}) {
  const token = randomBytes(24).toString("hex");
  let server = null;
  let port = 0;

  async function handleToolCall(name, args = {}) {
    if (!botGroup) throw new Error("BotGroupEngine unavailable");
    switch (name) {
      case "post_to_group": {
        const res = botGroup.postRoomMessage({
          groupId: args.groupId,
          senderKind: "bot",
          senderId: args.botId,
          mode: args.mode || "visible",
          text: args.text,
        });
        onEvent?.("room.message", { groupId: args.groupId, ...res });
        return res;
      }
      case "delegate_work": {
        const res = botGroup.delegateWork({
          groupId: args.groupId,
          fromBotId: args.fromBotId,
          toBotIds: args.toBotIds,
          goal: args.goal,
          stateHash: args.stateHash,
        });
        if (!res.ok && res.code === "CHAIN_STALLED_PAUSED") {
          onEvent?.("inbox.dirty", { groupId: args.groupId, reason: res.code });
        }
        return res;
      }
      case "settle_work": {
        const res = botGroup.settleWork({
          workId: args.workId,
          botId: args.botId,
          summary: args.summary,
        });
        onEvent?.("work.settled", res);
        return res;
      }
      default:
        throw Object.assign(new Error(`Unknown MCP tool: ${name}`), { code: -32601 });
    }
  }

  async function handleJsonRpc(msg) {
    const id = msg?.id ?? null;
    const method = msg?.method;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "magpie-hub-team-mcp", version: "0.1.0" },
        },
      };
    }
    if (method === "notifications/initialized") {
      return null;
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }
    if (method === "tools/call") {
      const { name, arguments: args } = msg.params || {};
      const res = await handleToolCall(name, args);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res,
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async function start() {
    if (server) return { url: `http://127.0.0.1:${port}/mcp`, token, port };
    server = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/mcp") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (!safeBearerMatch(req.headers.authorization, token)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total <= 1024 * 1024) chunks.push(c);
      });
      req.on("end", async () => {
        try {
          const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const out = await handleJsonRpc(msg);
          if (out === null) {
            res.writeHead(204);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
        } catch (err) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: err?.code || -32603, message: String(err?.message || err) },
          }));
        }
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    return { url: `http://127.0.0.1:${port}/mcp`, token, port };
  }

  function writeTempMcpConfig(dir) {
    if (!port) throw new Error("Loopback MCP server not started");
    const filePath = join(dir, "magpie-team-mcp.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        mcpServers: {
          "magpie-team": {
            type: "http",
            url: `http://127.0.0.1:${port}/mcp`,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      }, null, 2),
      "utf8",
    );
    return filePath;
  }

  async function stop() {
    if (!server) return;
    const s = server;
    server = null;
    port = 0;
    await new Promise((resolve) => s.close(resolve));
  }

  return {
    start,
    stop,
    writeTempMcpConfig,
    get url() { return port ? `http://127.0.0.1:${port}/mcp` : null; },
    get token() { return token; },
  };
}
