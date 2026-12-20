import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { MAX_FRAME_BYTES } from "./constants.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class WsSocket extends EventEmitter {
  constructor(socket, { maxPayloadBytes = MAX_FRAME_BYTES, req } = {}) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.req = req;
    this.readyState = 1; // OPEN
    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragTotal = 0;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit("close", 1006, String(err?.code || "SOCKET_ERROR"));
      }
    });
    socket.on("close", () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit("close", 1006, "");
      }
    });
  }

  send(data) {
    if (this.readyState !== 1) return false;
    const isBin = Buffer.isBuffer(data) || data instanceof Uint8Array;
    const payload = isBin ? Buffer.from(data) : Buffer.from(String(data), "utf8");
    const opcode = isBin ? 0x2 : 0x1;
    this._writeFrame(opcode, payload);
    return true;
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== 1) return;
    this._writeFrame(0x9, Buffer.from(data));
  }

  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 120);
    const body = Buffer.alloc(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    try {
      this._writeFrame(0x8, body);
      this.socket.end();
    } catch {
      try { this.socket.destroy(); } catch {}
    }
    this.readyState = 3;
    this.emit("close", code, reason);
  }

  _writeFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(Buffer.concat([header, payload]));
      }
    } catch {
      try { this.socket.destroy(); } catch {}
    }
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const big = this._buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayloadBytes)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, "Message too big");
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this._buf.length < totalLen) return;

      let payload = Buffer.from(this._buf.subarray(offset + maskLen, totalLen));
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      this._buf = this._buf.subarray(totalLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this._writeFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        this.emit("pong", payload);
        continue;
      }

      if (opcode === 0x0) {
        if (this._fragOpcode === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        this._fragTotal += payload.length;
        if (this._fragTotal > this.maxPayloadBytes) {
          this.close(1009, "Fragmented message too big");
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragTotal = 0;
          this.emit("message", op === 0x1 ? full.toString("utf8") : full, op === 0x2);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragTotal = payload.length;
        } else {
          this.emit("message", opcode === 0x1 ? payload.toString("utf8") : payload, opcode === 0x2);
        }
      } else {
        this.close(1002, "Unsupported opcode");
        return;
      }
    }
  }
}

export function createMinimalWsServer(httpServer, { path = null, maxPayloadBytes = MAX_FRAME_BYTES, onConnection } = {}) {
  const clients = new Set();

  const onUpgrade = (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || "/", "http://localhost");
      if (path && reqUrl.pathname !== path) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const key = req.headers["sec-websocket-key"];
      const upgrade = String(req.headers.upgrade || "").toLowerCase();
      if (!key || upgrade !== "websocket") {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const ws = new WsSocket(socket, { maxPayloadBytes, req });
      clients.add(ws);
      ws.on("close", () => clients.delete(ws));
      if (head && head.length) ws._onData(head);
      onConnection?.(ws, req);
    } catch {
      try { socket.destroy(); } catch {}
    }
  };

  httpServer.on("upgrade", onUpgrade);
  return {
    clients,
    closeAll(code = 1001, reason = "Server shutting down") {
      for (const c of [...clients]) c.close(code, reason);
    },
    dispose() {
      httpServer.off("upgrade", onUpgrade);
      this.closeAll();
    },
  };
}
