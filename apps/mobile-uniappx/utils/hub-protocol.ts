// uni-app x 蒸汽模式业务层协议类型与标准 TS 安全字段读取工具（零 UTSJSONObject 运行时依赖）
export type JsonObject = Record<string, unknown>

function readPath(obj: unknown, path: string): unknown {
  if (obj == null || typeof obj !== 'object') return undefined
  const rec = obj as JsonObject
  if (Object.prototype.hasOwnProperty.call(rec, path)) return rec[path]
  if (!path.includes('.')) return undefined
  const parts = path.split('.')
  let cur: unknown = rec
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = (cur as JsonObject)[parts[i]]
  }
  return cur
}

export function getStr(obj: unknown, path: string): string | null {
  const v = readPath(obj, path)
  return typeof v === 'string' ? v : null
}

export function getNum(obj: unknown, path: string): number | null {
  const v = readPath(obj, path)
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

export function getBool(obj: unknown, path: string): boolean | null {
  const v = readPath(obj, path)
  return typeof v === 'boolean' ? v : null
}

export function getObj(obj: unknown, path: string): JsonObject | null {
  const v = readPath(obj, path)
  return v != null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : null
}

export function getArr<T = unknown>(obj: unknown, path: string): T[] | null {
  const v = readPath(obj, path)
  return Array.isArray(v) ? (v as T[]) : null
}

export type PairingOffer = {
  v: number
  hostId: string
  hostName: string
  os: string
  pubKey: string
  fingerprint?: string
  otp: string
  candidates: string[]
  expiresAt: number
}

export type ConnectionStatus = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline'

export type HostNode = {
  hostId: string
  hostName: string
  os: string
  pubKey: string
  fingerprint: string
  candidates: string[]
  online: boolean
  connState?: ConnectionStatus
  activeTrack: string
  latencyMs: number
  bootId: string
  lastSeq: number
  pendingCount: number
  runningCount: number
  lastError?: string
}

export type RiskMeta = {
  level: string
  rank: number
  reason: string
  biometricRequired: boolean
  wristAllowEnabled: boolean
}

export type InboxItem = {
  id: string
  ref: string
  kind: string
  group: string
  at: number
  host: string
  hostId?: string
  hostName?: string
  sessionId?: string
  cwd?: string
  toolName?: string
  reason: string
  arguments?: string
  blocking?: boolean
  risk: RiskMeta
}

export type BotProfile = {
  id: string
  name: string
  engine: string
  role: string
  modelId: string
  thinkingLevel: string
  permissionPreset: string
  defaultWorkspace: string
  privateIsolated: boolean
  hostId?: string
  hostName?: string
}

export type GroupWorkspace = {
  id: string
  name: string
  workspacePath: string
  isolationMode: string
  adminBotId: string | null
  dispatchPolicy: string
  announcement: string
  paused: boolean
  pauseReason: string | null
  memberBotIds: string[]
  members: BotProfile[]
  hostId?: string
  hostName?: string
}

export type RoomMessage = {
  id: string
  groupId: string
  senderKind: string
  senderId: string
  mode: string
  text: string
  mentions: string[]
  createdAt: number
}

export type SessionSource = {
  kind: string
  verified?: boolean
}

export type SessionItem = {
  id: string
  client: string
  title: string
  project: string
  state: string
  phase: string
  pending: boolean
  source?: SessionSource
  hostId?: string
  hostName?: string
}

export type SessionTreeNode = {
  sessionId: string
  parentSessionId: string | null
  forkPointSeq: number | null
  botId: string | null
  groupId: string | null
  engine: string
  title: string
  workspacePath: string
  createdAt: number
}

export type QuotaWindowItem = {
  name: string
  percent: number | null
  left: number | null
  display: string
  resetsAt: string
  runsOut: string
  status: string
}

export type QuotaClientItem = {
  client: string
  status: string
  notice: string
  plan: string
  label: string
  sessionPercent: number | null
  weekPercent: number | null
}

export type QuotaProviderItem = {
  id: string
  provider: string
  name: string
  plan: string
  user: string
  freshness: string
  stale: boolean
  limitNoticeReason: string
  windows: QuotaWindowItem[]
}

export type QuotasPayload = {
  clients: QuotaClientItem[]
  providers: QuotaProviderItem[]
  staleCount: number
}

export type UsageClientRow = {
  client: string
  inTokens: number
  outTokens: number
  cacheRead: number
  total: number
  costUsd: number
  events: number
  source: string
}

export type UsageModelRow = {
  model: string
  inTokens: number
  outTokens: number
  cacheRead: number
  total: number
  costUsd: number | null
}

export type UsagePayload = {
  period: string
  scope: string
  totalTokens: number
  inTokens: number
  outTokens: number
  cacheRead: number
  events: number
  costUsd: number
  cacheSavedUsd: number
  costBasis: string
  avgTtftMs: number | null
  scanning: boolean
  byClient: UsageClientRow[]
  byModel: UsageModelRow[]
}

export type IntelResetProvider = {
  provider: string
  label: string
  consensus: string
  compareNote: string
  pendingTitle: string
  pendingWindow: string
  latestTitle: string
  latestConfirmTime: string
  vendorHealthy?: boolean | null
  vendorStatusText?: string
}

export type IntelHotTopic = {
  rank: number
  title: string
  url: string
  source: string
}

export type IntelDealItem = {
  id: string
  name: string
  provider: string
  contextLength: number | null
  source: string
}

export type IntelHealthItem = {
  id: string
  name: string
  status: string
  latencyMs: number | null
  itemCount: number
}

export type IntelPayload = {
  enabled: boolean
  offline: boolean
  standalone?: boolean
  fetchedAt?: number
  pendingCount: number
  agreedCount: number
  resets: IntelResetProvider[]
  hotTopics: IntelHotTopic[]
  freeCount: number
  freeModels: IntelDealItem[]
  communityDeals: IntelDealItem[]
  providersHealth: IntelHealthItem[]
}

export type HostControlSettings = {
  enabled: boolean
  hudMode: string
  position: string
  edgeAutoOrient: boolean
  privacyMode: boolean
  opacity: number
  petEnabled: boolean
  petSkin: string
  petSleep: boolean
  petFlightMode: string
}

export type HostSnapshotData = {
  hostId: string
  hostName: string
  inbox: InboxItem[]
  sessions: SessionItem[]
  bots: BotProfile[]
  groups: GroupWorkspace[]
  quotas: QuotasPayload | null
  usage: UsagePayload | null
  intel: IntelPayload | null
  todos: TodoItem[]
  notes: NoteItem[]
  settings: HostControlSettings | null
  lastSnapshotAt: number
}

export type WorkspaceEntry = {
  path: string
  type: string
  size: number
}

export type WorktreeItem = {
  path: string
  branch: string
  head: string
}

export type CheckpointItem = {
  ref: string
  seq: number
  commitSha: string
}

export type DiffLine = {
  kind: string
  text: string
}

export type AgentStreamState = {
  sessionKey: string
  groupId: string
  botId: string
  instanceId: string
  turnToken: string
  status: string
  text: string
  tools: string[]
  latestSeq: number
}

export type PetPackItem = {
  id: string
  skinId: string
  name: string
  desc: string
  author: string
}

export type PetChatMessage = {
  id: string
  role: string
  content: string
  action: string | null
  source: string
  ts: number
}

export type TodoItem = {
  id: string
  text: string
  done: boolean
  priority: string
  createdAt: number
}

export type NoteItem = {
  id: string
  title: string
  body: string
  pinned: boolean
  archived: boolean
  updatedAt: number
}

export type VoiceTelemetry = {
  track: string
  l0Ms: number | null
  totalMs: number | null
}

export type IslandOemProfile = {
  oemId: string
  brand: string
  nativeName: string
  apiStandard: string
  supportsNativeCapsule: boolean
  supportsOverlayCutout: boolean
}

export type IslandState = {
  active: boolean
  tightestLevel: string
  runningCount: number
  pendingCount: number
  headline: string
  topAskId: string
  topAskRiskRank: number
  agentsBrief: string
  tokenBrief: string
  quotaBrief: string
  resetBrief: string
  overlayMode: boolean
}

export type PetMood = 'idle' | 'sleep' | 'working' | 'waiting' | 'happy' | 'alert'

export function parsePairingUri(raw: string): PairingOffer | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 4096) return null
  let code = trimmed
  if (trimmed.toLowerCase().startsWith('magpie://')) {
    const qIdx = trimmed.indexOf('code=')
    if (qIdx === -1) return null
    const rest = trimmed.slice(qIdx + 5)
    const ampIdx = rest.indexOf('&')
    code = decodeURIComponent(ampIdx === -1 ? rest : rest.slice(0, ampIdx))
  }
  try {
    const b64 = code.replace(/-/g, '+').replace(/_/g, '/')
    const padLen = (4 - (b64.length % 4)) % 4
    const padded = b64 + '='.repeat(padLen)
    const rawStr = decodeBase64Utf8(padded)
    const obj = JSON.parse(rawStr) as JsonObject
    const v = getNum(obj, 'v') ?? 0
    const hostId = getStr(obj, 'hostId') ?? ''
    const pubKey = getStr(obj, 'pubKey') ?? ''
    const otp = getStr(obj, 'otp') ?? ''
    if (v !== 1 || hostId === '' || pubKey === '' || otp === '') return null
    const cands: string[] = []
    const arr = getArr<string>(obj, 'candidates')
    if (arr != null) {
      for (let i = 0; i < arr.length; i++) {
        if (typeof arr[i] === 'string') cands.push(arr[i])
      }
    }
    return {
      v,
      hostId,
      hostName: getStr(obj, 'hostName') ?? hostId,
      os: getStr(obj, 'os') ?? 'unknown',
      pubKey,
      fingerprint: getStr(obj, 'fingerprint') ?? '',
      otp,
      candidates: cands,
      expiresAt: getNum(obj, 'expiresAt') ?? 0
    }
  } catch (_e) {
    return null
  }
}

function decodeBase64Utf8(b64: string): string {
  if (typeof uni !== 'undefined' && typeof uni.base64ToArrayBuffer === 'function') {
    const ab = uni.base64ToArrayBuffer(b64)
    const view = new Uint8Array(ab)
    let out = ''
    for (let i = 0; i < view.length; i++) {
      out += String.fromCharCode(view[i])
    }
    return decodeURIComponent(escape(out))
  }
  const raw = atob(b64)
  return decodeURIComponent(escape(raw))
}
