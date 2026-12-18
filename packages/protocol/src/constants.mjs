export const PROTOCOL_VERSION = 1;
export const MIN_COMPAT_VERSION = 1;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB
export const PAIRING_URI_MAX_LEN = 4096;
export const COMPRESS_THRESHOLD_BYTES = 1024;
export const WRIST_PACKET_MAX_BYTES = 256;

export const CAPABILITIES = Object.freeze([
  "e2ee.x25519-chacha20.v1",
  "framing.zstd.v2",
  "inbox.unified.v1",
  "approval.blocking.v1",
  "sessions.fork.v1",
  "workspaces.worktree.v1",
  "workspaces.checkpoints.v1",
  "collab.multi-bot-group.v1",
  "voice.fast-grammar.v1",
  "wearable.wrist-packet.v1",
]);

export const SPLICE_STATE = Object.freeze({
  PRE_AUTH_ADMITTED: "pre-auth-admitted",
  HOST_ATTACHED: "host-attached",
  SPLICED: "spliced",
  E2EE_CONFIRMABLE: "e2ee-confirmable",
  TEARDOWN: "teardown",
});

export const SPLICE_FORWARD_TRANSITIONS = Object.freeze({
  [SPLICE_STATE.PRE_AUTH_ADMITTED]: [SPLICE_STATE.HOST_ATTACHED, SPLICE_STATE.TEARDOWN],
  [SPLICE_STATE.HOST_ATTACHED]: [SPLICE_STATE.SPLICED, SPLICE_STATE.TEARDOWN],
  [SPLICE_STATE.SPLICED]: [SPLICE_STATE.E2EE_CONFIRMABLE, SPLICE_STATE.TEARDOWN],
  [SPLICE_STATE.E2EE_CONFIRMABLE]: [SPLICE_STATE.TEARDOWN],
  [SPLICE_STATE.TEARDOWN]: [],
});

export const CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  AUTH_FAILED: 4001,
  KEY_PIN_MISMATCH: 4002,
  HOST_OFFLINE: 4003,
  REVOKED: 4004,
  VERSION_INCOMPATIBLE: 4005,
});

export const AGENT_ENGINES = Object.freeze([
  "claude",
  "codex",
  "gemini",
  "opencode",
  "dsh",
  "qwen",
  "mimocode",
  "cursor",
  "agy",
  "kimi",
  "qoder",
  "copilot",
  "devin",
  "custom-acp",
]);
