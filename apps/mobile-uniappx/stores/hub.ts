import { reactive } from 'vue'
import { getArr, getBool, getNum, getObj, getStr } from '../utils/hub-protocol'
import type {
  AgentStreamState,
  BotProfile,
  GroupWorkspace,
  HostNode,
  InboxItem,
  IntelDealItem,
  IntelHealthItem,
  IntelPayload,
  IntelResetProvider,
  IslandState,
  JsonObject,
  NoteItem,
  PairingOffer,
  PetChatMessage,
  PetMood,
  PetPackItem,
  QuotaClientItem,
  QuotaProviderItem,
  QuotasPayload,
  QuotaWindowItem,
  RoomMessage,
  SessionItem,
  SessionTreeNode,
  TodoItem,
  UsageClientRow,
  UsageModelRow,
  UsagePayload,
  VoiceTelemetry,
} from '../utils/hub-protocol'
import { connections, connectHost } from '../utils/transport'
import { updateDynamicIsland } from '@/uni_modules/magpie-island-uts'
import { postApprovalNotification } from '@/uni_modules/magpie-push-uts'
import { pushWristDigest } from '@/uni_modules/magpie-wearable-uts'
import { speakText, stopVoiceCapture } from '@/uni_modules/magpie-voice-uts'

const STORAGE_HOSTS_KEY = 'magpie_hub_paired_hosts_v1'

export type HubState = {
  hosts: HostNode[]
  activeHostId: string
  inbox: InboxItem[]
  sessions: SessionItem[]
  sessionTree: SessionTreeNode[]
  bots: BotProfile[]
  groups: GroupWorkspace[]
  roomMessages: RoomMessage[]
  activeGroupId: string
  activeStreams: AgentStreamState[]
  quotas: QuotasPayload | null
  usage: UsagePayload | null
  usagePeriod: string
  usageScope: string
  intel: IntelPayload | null
  petMood: PetMood
  petSkin: string
  petBubble: string
  petPacks: PetPackItem[]
  petChat: PetChatMessage[]
  todos: TodoItem[]
  notes: NoteItem[]
  voiceSessionId: string
  voiceEpoch: number
  voiceLastSpoken: string
  voiceTelemetry: VoiceTelemetry | null
  island: IslandState
  privacyMode: boolean
  currency: string
  quotaPolarity: string
  loading: boolean
}

export const hubStore = reactive<HubState>({
  hosts: [],
  activeHostId: '',
  inbox: [],
  sessions: [],
  sessionTree: [],
  bots: [],
  groups: [],
  roomMessages: [],
  activeGroupId: '',
  activeStreams: [],
  quotas: null,
  usage: null,
  usagePeriod: '24h',
  usageScope: 'all',
  intel: null,
  petMood: 'idle',
  petSkin: 'real',
  petBubble: '',
  petPacks: [],
  petChat: [],
  todos: [],
  notes: [],
  voiceSessionId: '',
  voiceEpoch: 1,
  voiceLastSpoken: '',
  voiceTelemetry: null,
  island: {
    active: false,
    tightestLevel: 'ok',
    runningCount: 0,
    pendingCount: 0,
    headline: '等待配对主机',
    topAskId: '',
    topAskRiskRank: 0
  },
  privacyMode: false,
  currency: 'USD',
  quotaPolarity: 'remaining',
  loading: false
})

export function resolvePetMood(inbox: InboxItem[], sessions: SessionItem[]): PetMood {
  if (inbox.some((i) => i.group === 'decide')) return 'waiting'
  if (inbox.some((i) => i.group === 'fix')) return 'alert'
  if (sessions.some((s) => s.state === 'running') || hubStore.activeStreams.some((s) => s.status === 'running')) return 'working'
  return 'idle'
}

function encodeClientWristDigest(item: InboxItem): string {
  const rk = item.risk.rank
  const acts = rk >= 2 ? ['open', 'no'] : ['ok', 'no']
  const pkt = JSON.stringify({
    t: 'ask',
    id: item.ref.slice(0, 24),
    ag: item.host.slice(0, 12),
    rk,
    s: item.reason.replace(/\s+/g, ' ').trim().slice(0, 48),
    acts,
  })
  return pkt.slice(0, 256)
}

function syncIslandAndPet() {
  const decideCount = hubStore.inbox.filter((i) => i.group === 'decide').length
  const streamRunning = hubStore.activeStreams.filter((s) => s.status === 'running').length
  const runningCount = hubStore.sessions.filter((s) => s.state === 'running').length + streamRunning
  const top = hubStore.inbox.find((i) => i.group === 'decide')
  hubStore.petMood = resolvePetMood(hubStore.inbox, hubStore.sessions)
  hubStore.island = {
    active: hubStore.hosts.some((h) => h.online),
    tightestLevel: decideCount > 0 ? 'warn' : 'ok',
    runningCount,
    pendingCount: decideCount,
    headline: top != null ? top.reason : (runningCount > 0 ? `${runningCount} 个 Agent 正在工作` : '全部平稳运行'),
    topAskId: top != null ? top.ref : '',
    topAskRiskRank: top != null ? top.risk.rank : 0
  }
  updateDynamicIsland(hubStore.island)
}

function parseQuotasPayload(raw: JsonObject | null): QuotasPayload | null {
  if (raw == null) return null
  const clients: QuotaClientItem[] = []
  const rawClients = getArr<JsonObject>(raw, 'clients') ?? []
  for (let i = 0; i < rawClients.length; i++) {
    const c = rawClients[i]
    const acc = getObj(c, 'account')
    const q = getObj(c, 'quotas')
    clients.push({
      client: getStr(c, 'client') ?? 'unknown',
      status: getStr(c, 'status') ?? 'unknown',
      notice: getStr(c, 'notice') ?? '',
      plan: getStr(acc, 'plan') ?? '',
      label: getStr(acc, 'label') ?? '',
      sessionPercent: getNum(q, 'session.percent'),
      weekPercent: getNum(q, 'week.percent'),
    })
  }

  const providers: QuotaProviderItem[] = []
  const rawProvs = getArr<JsonObject>(raw, 'providers') ?? []
  for (let i = 0; i < rawProvs.length; i++) {
    const p = rawProvs[i]
    const windows: QuotaWindowItem[] = []
    const rawWs = getArr<JsonObject>(p, 'windows') ?? []
    for (let j = 0; j < rawWs.length; j++) {
      const w = rawWs[j]
      windows.push({
        name: getStr(w, 'name') ?? '',
        percent: getNum(w, 'percent'),
        left: getNum(w, 'left'),
        display: getStr(w, 'display') ?? '',
        resetsAt: getStr(w, 'resetsAt') ?? '',
        runsOut: getStr(w, 'runsOut') ?? '',
        status: getStr(w, 'status') ?? 'normal',
      })
    }
    const ln = getObj(p, 'limitNotice')
    providers.push({
      id: getStr(p, 'id') ?? String(i),
      provider: getStr(p, 'provider') ?? '',
      name: getStr(p, 'name') ?? '',
      plan: getStr(p, 'plan') ?? '',
      user: getStr(p, 'user') ?? '',
      freshness: getStr(p, 'freshness') ?? 'unknown',
      stale: getBool(p, 'stale') ?? false,
      limitNoticeReason: getStr(ln, 'why') ?? '',
      windows,
    })
  }

  return {
    clients,
    providers,
    staleCount: getNum(raw, 'providerTotals.stale') ?? 0,
  }
}

function parseUsagePayload(raw: JsonObject | null, period: string, scope: string): UsagePayload | null {
  if (raw == null) return null
  const byClient: UsageClientRow[] = []
  const rawByClient = getObj(raw, 'byClient')
  if (rawByClient != null) {
    const keys = Object.keys(rawByClient)
    for (let i = 0; i < keys.length; i++) {
      const cid = keys[i]
      const row = getObj(rawByClient, cid)
      if (row == null) continue
      byClient.push({
        client: cid,
        inTokens: getNum(row, 'in') ?? 0,
        outTokens: getNum(row, 'out') ?? 0,
        cacheRead: getNum(row, 'cacheRead') ?? 0,
        total: getNum(row, 'total') ?? 0,
        costUsd: getNum(row, 'cost') ?? 0,
        events: getNum(row, 'events') ?? 0,
        source: getStr(row, 'source') ?? 'local',
      })
    }
    byClient.sort((a, b) => b.total - a.total)
  }

  const byModel: UsageModelRow[] = []
  const rawByModel = getArr<JsonObject>(raw, 'byModel') ?? []
  for (let i = 0; i < rawByModel.length; i++) {
    const m = rawByModel[i]
    const iT = getNum(m, 'in') ?? 0
    const oT = getNum(m, 'out') ?? 0
    byModel.push({
      model: getStr(m, 'model') ?? 'unknown',
      inTokens: iT,
      outTokens: oT,
      cacheRead: getNum(m, 'cacheRead') ?? 0,
      total: iT + oT,
      costUsd: getNum(m, 'cost'),
    })
  }

  return {
    period: getStr(raw, 'period') ?? period,
    scope: getStr(raw, 'scope') ?? scope,
    totalTokens: getNum(raw, 'totals.total') ?? 0,
    inTokens: getNum(raw, 'totals.in') ?? 0,
    outTokens: getNum(raw, 'totals.out') ?? 0,
    cacheRead: getNum(raw, 'totals.cacheRead') ?? 0,
    events: getNum(raw, 'totals.events') ?? 0,
    costUsd: getNum(raw, 'cost.usd') ?? 0,
    cacheSavedUsd: getNum(raw, 'cost.cacheSavedUsd') ?? 0,
    costBasis: getStr(raw, 'cost.basis') ?? '',
    avgTtftMs: getNum(raw, 'health.avgTtftMs'),
    scanning: getBool(raw, 'scanning') ?? false,
    byClient,
    byModel,
  }
}

function parseIntelPayload(raw: JsonObject | null): IntelPayload | null {
  if (raw == null) return null
  const resetsObj = getObj(raw, 'resets')
  const resets: IntelResetProvider[] = []
  const rawProvs = getArr<JsonObject>(resetsObj, 'providers') ?? []
  for (let i = 0; i < rawProvs.length; i++) {
    const p = rawProvs[i]
    const pendingArr = getArr<JsonObject>(p, 'pending') ?? []
    const firstPending = pendingArr.length > 0 ? pendingArr[0] : null
    const latest = getObj(p, 'latest')
    const cmp = getObj(p, 'comparison')
    resets.push({
      provider: getStr(p, 'provider') ?? '',
      label: getStr(p, 'label') ?? (getStr(p, 'provider') ?? ''),
      consensus: getStr(cmp, 'consensus') ?? 'none',
      compareNote: getStr(cmp, 'compareNote') ?? '',
      pendingTitle: getStr(firstPending, 'title') ?? '',
      pendingWindow: getStr(firstPending, 'windowText') ?? '',
      latestTitle: getStr(latest, 'title') ?? '',
      latestConfirmTime: getStr(latest, 'confirmTime') ?? '',
    })
  }

  const dealsObj = getObj(raw, 'deals')
  const freeModels: IntelDealItem[] = []
  const rawFree = getArr<JsonObject>(dealsObj, 'freeModels') ?? []
  for (let i = 0; i < rawFree.length && i < 16; i++) {
    const d = rawFree[i]
    freeModels.push({
      id: getStr(d, 'id') ?? String(i),
      name: getStr(d, 'name') ?? (getStr(d, 'id') ?? ''),
      provider: getStr(d, 'provider') ?? 'openrouter',
      contextLength: getNum(d, 'contextLength'),
      source: 'openrouter',
    })
  }

  const communityDeals: IntelDealItem[] = []
  const rawComm = getArr<JsonObject>(dealsObj, 'communityDeals') ?? []
  for (let i = 0; i < rawComm.length && i < 10; i++) {
    const d = rawComm[i]
    communityDeals.push({
      id: getStr(d, 'id') ?? String(i),
      name: getStr(d, 'title') ?? '',
      provider: getStr(d, 'provider') ?? 'aihot',
      contextLength: null,
      source: 'aihot',
    })
  }

  const providersHealth: IntelHealthItem[] = []
  const rawHealth = getArr<JsonObject>(raw, 'providersHealth') ?? []
  for (let i = 0; i < rawHealth.length; i++) {
    const h = rawHealth[i]
    providersHealth.push({
      id: getStr(h, 'id') ?? '',
      name: getStr(h, 'name') ?? '',
      status: getStr(h, 'status') ?? 'idle',
      latencyMs: getNum(h, 'latencyMs'),
      itemCount: getNum(h, 'itemCount') ?? 0,
    })
  }

  return {
    enabled: getBool(raw, 'enabled') ?? true,
    offline: getBool(raw, 'offline') ?? false,
    pendingCount: getNum(resetsObj, 'pendingCount') ?? 0,
    agreedCount: getNum(resetsObj, 'agreedCount') ?? 0,
    resets,
    freeCount: getNum(dealsObj, 'freeCount') ?? freeModels.length,
    freeModels,
    communityDeals,
    providersHealth,
  }
}

function handleAgentEvent(ev: JsonObject) {
  const sessionKey = getStr(ev, 'sessionKey') ?? ''
  if (sessionKey === '') return
  const evType = getStr(ev, 'type') ?? ''
  const seq = getNum(ev, 'seq') ?? 0
  const st = hubStore.activeStreams.find((s) => s.sessionKey === sessionKey)

  if (evType === 'turn.started') {
    const fresh: AgentStreamState = {
      sessionKey,
      groupId: getStr(ev, 'groupId') ?? '',
      botId: getStr(ev, 'botId') ?? '',
      instanceId: getStr(ev, 'instanceId') ?? '',
      turnToken: getStr(ev, 'turnToken') ?? '',
      status: 'running',
      text: '',
      tools: [],
      latestSeq: seq,
    }
    if (st != null) {
      const idx = hubStore.activeStreams.indexOf(st)
      hubStore.activeStreams[idx] = fresh
    } else {
      hubStore.activeStreams.push(fresh)
    }
    syncIslandAndPet()
    return
  }

  if (st == null) return
  if (seq <= st.latestSeq) return
  st.latestSeq = seq

  if (evType === 'agent.delta') {
    st.text += getStr(ev, 'text') ?? ''
  } else if (evType === 'agent.tool.call') {
    const tName = getStr(ev, 'toolName') ?? 'tool'
    if (!st.tools.includes(tName)) st.tools.push(tName)
  } else if (evType === 'turn.done' || evType === 'turn.cancelled' || evType === 'turn.error') {
    st.status = evType === 'turn.done' ? 'done' : (evType === 'turn.cancelled' ? 'cancelled' : 'error')
    if (evType === 'turn.done' && st.groupId !== '' && st.groupId === hubStore.activeGroupId) {
      loadGroupMessages(st.groupId)
    }
    syncIslandAndPet()
  }
}

export function initHubStore() {
  try {
    const raw = uni.getStorageSync(STORAGE_HOSTS_KEY) as string
    if (raw != null && raw !== '') {
      const list = JSON.parse(raw) as HostNode[]
      hubStore.hosts = list
      if (list.length > 0) {
        hubStore.activeHostId = list[0].hostId
        list.forEach((h) => connectHostNode(h, '', null))
      }
    }
  } catch (_e) {
    // 首次无缓存属于正常零态
  }
}

export function pairAndAddHost(offer: PairingOffer, cb: (ok: boolean, err: string) => void) {
  const node: HostNode = {
    hostId: offer.hostId,
    hostName: offer.hostName,
    os: offer.os,
    pubKey: offer.pubKey,
    fingerprint: offer.fingerprint ?? '',
    candidates: offer.candidates,
    online: false,
    activeTrack: '',
    latencyMs: 0,
    bootId: '',
    lastSeq: 0,
    pendingCount: 0,
    runningCount: 0
  }
  connectHostNode(node, offer.otp, offer, (ok, err) => {
    if (ok) {
      const idx = hubStore.hosts.findIndex((h) => h.hostId === node.hostId)
      if (idx >= 0) hubStore.hosts[idx] = node
      else hubStore.hosts.push(node)
      hubStore.activeHostId = node.hostId
      uni.setStorageSync(STORAGE_HOSTS_KEY, JSON.stringify(hubStore.hosts))
      refreshActiveHost()
    }
    cb(ok, err)
  })
}

function connectHostNode(node: HostNode, otp: string, offer: PairingOffer | null, cb?: (ok: boolean, err: string) => void) {
  connectHost(
    node,
    otp,
    offer,
    (event, data) => {
      if (event === 'inbox.changed') {
        refreshActiveHost()
      } else if (event === 'room.message') {
        if (hubStore.activeGroupId !== '' && getStr(data, 'groupId') === hubStore.activeGroupId) {
          loadGroupMessages(hubStore.activeGroupId)
        }
      } else if (event === 'agent.event') {
        handleAgentEvent(data)
      } else if (event === 'voice.tts.chunk') {
        const ep = getNum(data, 'epoch') ?? 1
        if (ep >= hubStore.voiceEpoch) {
          hubStore.voiceEpoch = ep
          const txt = getStr(data, 'text') ?? ''
          if (txt !== '') {
            hubStore.voiceLastSpoken = txt
            speakText(txt)
          }
        }
      } else if (event === 'voice.tts.flush') {
        const ep = getNum(data, 'epoch') ?? (hubStore.voiceEpoch + 1)
        hubStore.voiceEpoch = ep
        stopVoiceCapture()
      }
    },
    (ok, err) => {
      if (ok && cb == null) refreshActiveHost()
      if (cb != null) cb(ok, err)
    }
  )
}

export function refreshActiveHost() {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  hubStore.loading = true
  conn.rpc(
    'hud.snapshot',
    { period: hubStore.usagePeriod, scope: hubStore.usageScope },
    (ok, res, _err) => {
      hubStore.loading = false
      if (!ok || res == null) return
      const prevIds = new Set(hubStore.inbox.map((x) => x.id))
      hubStore.inbox = getArr<InboxItem>(res, 'inbox.items') ?? []
      hubStore.sessions = getArr<SessionItem>(res, 'sessions') ?? []
      hubStore.bots = getArr<BotProfile>(res, 'bots') ?? []
      hubStore.groups = getArr<GroupWorkspace>(res, 'groups') ?? []
      hubStore.quotas = parseQuotasPayload(getObj(res, 'quotas'))
      hubStore.usage = parseUsagePayload(getObj(res, 'tokens'), hubStore.usagePeriod, hubStore.usageScope)
      hubStore.intel = parseIntelPayload(getObj(res, 'intel'))
      hubStore.todos = getArr<TodoItem>(res, 'todos.items') ?? []
      hubStore.notes = getArr<NoteItem>(res, 'notes.items') ?? []

      const topNew = hubStore.inbox.find((i) => i.group === 'decide' && !prevIds.has(i.id))
      if (topNew != null) {
        postApprovalNotification(topNew)
        pushWristDigest(encodeClientWristDigest(topNew))
      }
      syncIslandAndPet()
    },
  )
}

export function loadComputeUsage(period: string, scope: string) {
  hubStore.usagePeriod = period
  hubStore.usageScope = scope
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('compute.usage', { period, scope }, (ok, res) => {
    if (ok && res != null) {
      hubStore.usage = parseUsagePayload(res, period, scope)
    }
  })
}

export function refreshComputeQuotas() {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('compute.quotas', {}, (ok, res) => {
    if (ok && res != null) {
      hubStore.quotas = parseQuotasPayload(res)
    }
  })
}

export function refreshComputeIntel(force: boolean = false) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('compute.intel', { force }, (ok, res) => {
    if (ok && res != null) {
      hubStore.intel = parseIntelPayload(res)
    }
  })
}

export function loadGroupMessages(groupId: string) {
  if (groupId === '') return
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('groups.messages', { groupId, limit: 120 }, (ok, res) => {
    if (ok && res != null) {
      hubStore.roomMessages = getArr<RoomMessage>(res, 'messages') ?? []
    }
  })
}

export function loadSessionTree() {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('sessions.tree', {}, (ok, res) => {
    if (ok && res != null) {
      hubStore.sessionTree = getArr<SessionTreeNode>(res, 'tree') ?? []
    }
  })
}

export function cancelActiveStream(sessionKey: string, turnToken: string) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('agent.cancel', { sessionKey, turnToken }, (ok, _res, err) => {
    if (!ok) uni.showToast({ title: err || '取消失败', icon: 'none' })
  })
}

export function steerActiveStream(sessionKey: string, prompt: string, mode: string = 'queue') {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('agent.steer', { sessionKey, prompt, mode }, (ok, _res, err) => {
    if (!ok) uni.showToast({ title: err || '插话失败', icon: 'none' })
  })
}

export function loadPetWorkshop() {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('pet.packs', {}, (ok, res) => {
    if (ok && res != null) {
      hubStore.petPacks = getArr<PetPackItem>(res, 'packs') ?? []
    }
  })
  conn.rpc('pet.chat.history', {}, (ok, res) => {
    if (ok && res != null) {
      hubStore.petChat = getArr<PetChatMessage>(res, 'messages') ?? []
    }
  })
  conn.rpc('todos.list', {}, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
  conn.rpc('notes.list', { archived: false }, (ok, res) => {
    if (ok && res != null) hubStore.notes = getArr<NoteItem>(res, 'items') ?? []
  })
}

export function sendPetMessage(text: string, cb?: (ok: boolean, action: string | null) => void) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('pet.chat.send', { text }, (ok, res) => {
    if (ok && res != null) {
      hubStore.petChat = getArr<PetChatMessage>(res, 'messages') ?? []
      const act = getStr(res, 'action')
      if (cb != null) cb(true, act)
    } else if (cb != null) {
      cb(false, null)
    }
  })
}

export function clearPetChat() {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('pet.chat.clear', {}, (ok) => {
    if (ok) hubStore.petChat = []
  })
}

export function addHubTodo(text: string) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('todos.add', { text }, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
}

export function toggleHubTodo(id: string) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('todos.toggle', { id }, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
}

export function deleteHubTodo(id: string) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('todos.delete', { id }, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
}

export function addHubNote(body: string) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null || !conn.connected) return
  conn.rpc('notes.add', { body }, (ok, res) => {
    if (ok && res != null) hubStore.notes = getArr<NoteItem>(res, 'items') ?? []
  })
}

export function answerInboxAsk(item: InboxItem, value: string, feedback: string = '', biometricVerified: boolean = false, cb?: (ok: boolean, err: string) => void) {
  const conn = connections.get(hubStore.activeHostId)
  if (conn == null) return
  conn.rpc(
    'inbox.answer',
    {
      id: item.id,
      ref: item.ref,
      value,
      feedback,
      by: 'mobile',
      biometricVerified
    },
    (ok, _res, err) => {
      if (ok) {
        hubStore.inbox = hubStore.inbox.filter((x) => x.id !== item.id)
        syncIslandAndPet()
      }
      if (cb != null) cb(ok, err)
    }
  )
}
