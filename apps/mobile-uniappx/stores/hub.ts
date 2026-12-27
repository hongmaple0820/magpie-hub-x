import { reactive } from 'vue'
import { getArr, getBool, getNum, getObj, getStr } from '../utils/hub-protocol'
import type {
  AgentStreamState,
  BotProfile,
  ConnectionStatus,
  GroupWorkspace,
  HostControlSettings,
  HostNode,
  HostSnapshotData,
  InboxItem,
  IntelDealItem,
  IntelHealthItem,
  IntelHotTopic,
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
import { connections, connectHost, disconnectHost, HostConnection } from '../utils/transport'
import { fetchStandaloneIntel, loadCachedStandaloneIntel } from '../utils/intel-standalone'
import { getIslandOemProfile, stopDynamicIsland, updateDynamicIsland } from '@/uni_modules/magpie-island-uts'
import { postApprovalNotification, startKeepaliveService } from '@/uni_modules/magpie-push-uts'
import { pushWristDigest } from '@/uni_modules/magpie-wearable-uts'
import { speakText, stopVoiceCapture } from '@/uni_modules/magpie-voice-uts'
import { startFloatingPet, stopFloatingPet, syncFloatingPet } from '@/uni_modules/magpie-pet-uts'
import { agentBrand } from '../utils/agents'

const STORAGE_HOSTS_KEY = 'magpie_hub_paired_hosts_v1'
const STORAGE_PREFS_KEY = 'magpie_hub_prefs_v2'
const STORAGE_ACTIVE_HOST_KEY = 'magpie_hub_active_host_v1'
const STORAGE_HOST_SCOPE_KEY = 'magpie_hub_host_scope_v1'

let roomLoadSeq = 0
const snapshotReqSeqByHost = new Map<string, number>()

export type HubState = {
  hosts: HostNode[]
  activeHostId: string
  hostScope: string // 'all' | hostId
  hostData: Record<string, HostSnapshotData>
  inbox: InboxItem[]
  sessions: SessionItem[]
  sessionTree: SessionTreeNode[]
  bots: BotProfile[]
  groups: GroupWorkspace[]
  roomMessages: RoomMessage[]
  activeGroupId: string
  activeGroupHostId: string
  workspaceRootOverride: string
  activeStreams: AgentStreamState[]
  quotas: QuotasPayload | null
  usage: UsagePayload | null
  usagePeriod: string
  usageScope: string
  intel: IntelPayload | null
  standaloneIntel: IntelPayload
  intelLoading: boolean
  // 手机/移动端本机 HUD（灵动岛）与小鹊桌宠（与远程 PC 主机 HUD/桌宠独立）
  localHudEnabled: boolean
  islandOverlayEnabled: boolean
  islandOemStyle: string // 'auto' | 'apple' | 'hyperos' | 'harmony' | 'coloros' | 'originos' | 'magicos'
  islandOemDetected: string
  islandOemNativeName: string
  islandOemApiStandard: string
  localPetEnabled: boolean
  petSleep: boolean
  petAffinity: number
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
  lastSnapshotAt: number
  lastError: string
}

const initialStandaloneIntel = loadCachedStandaloneIntel()
const initialOemProfile = (() => {
  try {
    return getIslandOemProfile()
  } catch (_e) {
    return {
      oemId: 'hyperos',
      brand: 'Magpie HUD',
      nativeName: '鹊枢 灵动岛',
      apiStandard: '多端自适应灵动岛',
      supportsNativeCapsule: false,
      supportsOverlayCutout: false,
    }
  }
})()

export const hubStore = reactive<HubState>({
  hosts: [],
  activeHostId: '',
  hostScope: 'all',
  hostData: {},
  inbox: [],
  sessions: [],
  sessionTree: [],
  bots: [],
  groups: [],
  roomMessages: [],
  activeGroupId: '',
  activeGroupHostId: '',
  workspaceRootOverride: '',
  activeStreams: [],
  quotas: null,
  usage: null,
  usagePeriod: '24h',
  usageScope: 'all',
  intel: initialStandaloneIntel,
  standaloneIntel: initialStandaloneIntel,
  intelLoading: false,
  localHudEnabled: true,
  islandOverlayEnabled: false,
  islandOemStyle: 'auto',
  islandOemDetected: initialOemProfile.oemId,
  islandOemNativeName: initialOemProfile.nativeName,
  islandOemApiStandard: initialOemProfile.apiStandard,
  localPetEnabled: true,
  petSleep: false,
  petAffinity: 12,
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
    tightestLevel: 'idle',
    runningCount: 0,
    pendingCount: 0,
    headline: '等待配对主机',
    topAskId: '',
    topAskRiskRank: 0,
    agentsBrief: '',
    tokenBrief: '',
    quotaBrief: '',
    resetBrief: '',
    overlayMode: false,
  },
  privacyMode: false,
  currency: 'USD',
  quotaPolarity: 'remaining',
  loading: false,
  lastSnapshotAt: 0,
  lastError: '',
})

function savePrefs() {
  try {
    uni.setStorageSync(
      STORAGE_PREFS_KEY,
      JSON.stringify({
        privacyMode: hubStore.privacyMode,
        currency: hubStore.currency,
        quotaPolarity: hubStore.quotaPolarity,
        petSkin: hubStore.petSkin,
        petSleep: hubStore.petSleep,
        petAffinity: hubStore.petAffinity,
        localHudEnabled: hubStore.localHudEnabled,
        islandOverlayEnabled: hubStore.islandOverlayEnabled,
        islandOemStyle: hubStore.islandOemStyle,
        localPetEnabled: hubStore.localPetEnabled,
      }),
    )
  } catch (_e) {}
}

function loadPrefs() {
  try {
    const raw = uni.getStorageSync(STORAGE_PREFS_KEY) as string
    if (!raw) return
    const p = JSON.parse(raw) as JsonObject
    const priv = getBool(p, 'privacyMode')
    if (priv != null) hubStore.privacyMode = priv
    const cur = getStr(p, 'currency')
    if (cur === 'USD' || cur === 'CNY') hubStore.currency = cur
    const pol = getStr(p, 'quotaPolarity')
    if (pol === 'remaining' || pol === 'used') hubStore.quotaPolarity = pol
    const skin = getStr(p, 'petSkin')
    if (skin != null && skin !== '') hubStore.petSkin = skin
    const pSleep = getBool(p, 'petSleep')
    if (pSleep != null) hubStore.petSleep = pSleep
    const pAff = getNum(p, 'petAffinity')
    if (pAff != null && pAff >= 0) hubStore.petAffinity = pAff
    const lh = getBool(p, 'localHudEnabled')
    if (lh != null) hubStore.localHudEnabled = lh
    const ioe = getBool(p, 'islandOverlayEnabled')
    if (ioe != null) hubStore.islandOverlayEnabled = ioe
    const ios = getStr(p, 'islandOemStyle')
    if (ios != null && ios !== '') hubStore.islandOemStyle = ios
    const lp = getBool(p, 'localPetEnabled')
    if (lp != null) hubStore.localPetEnabled = lp
  } catch (_e) {}
}

function saveHosts() {
  try {
    uni.setStorageSync(STORAGE_HOSTS_KEY, JSON.stringify(hubStore.hosts))
    uni.setStorageSync(STORAGE_ACTIVE_HOST_KEY, hubStore.activeHostId)
    uni.setStorageSync(STORAGE_HOST_SCOPE_KEY, hubStore.hostScope)
  } catch (_e) {}
}

export function resolveTargetHostId(explicitHostId?: string): string {
  if (explicitHostId && explicitHostId !== '' && explicitHostId !== 'all') return explicitHostId
  if (hubStore.hostScope !== 'all' && hubStore.hosts.some((h) => h.hostId === hubStore.hostScope)) {
    return hubStore.hostScope
  }
  if (hubStore.activeHostId !== '' && hubStore.hosts.some((h) => h.hostId === hubStore.activeHostId)) {
    return hubStore.activeHostId
  }
  const online = hubStore.hosts.find((h) => h.online)
  if (online != null) return online.hostId
  return hubStore.hosts.length > 0 ? hubStore.hosts[0].hostId : ''
}

function getOnlineConn(notifyOffline: boolean = true, targetHostId?: string): HostConnection | null {
  const hid = resolveTargetHostId(targetHostId)
  const conn = connections.get(hid)
  if (conn == null || !conn.connected) {
    if (notifyOffline) {
      uni.showToast({
        title: hubStore.hosts.length === 0 ? '请先配对主机' : '目标主机离线',
        icon: 'none',
      })
    }
    return null
  }
  return conn
}

export function setLocalHudEnabled(on: boolean) {
  hubStore.localHudEnabled = on
  savePrefs()
  if (on) updateDynamicIsland(hubStore.island)
  else stopDynamicIsland()
}

export function setIslandOverlayEnabled(on: boolean) {
  hubStore.islandOverlayEnabled = on
  savePrefs()
  syncIslandAndPet()
}

export function setIslandOemStyle(style: string) {
  hubStore.islandOemStyle = style || 'auto'
  savePrefs()
}

export function setLocalPetEnabled(on: boolean) {
  hubStore.localPetEnabled = on
  savePrefs()
  if (on) {
    startFloatingPet(hubStore.petSkin, hubStore.petMood)
    syncIslandAndPet()
  } else {
    stopFloatingPet()
  }
}

export function setPetSleep(sleep: boolean) {
  hubStore.petSleep = sleep
  savePrefs()
  syncIslandAndPet()
}

export function addPetAffinity(delta: number = 1) {
  hubStore.petAffinity = Math.min(999, Math.max(0, hubStore.petAffinity + delta))
  savePrefs()
}

export function setPrivacyMode(on: boolean) {
  hubStore.privacyMode = on
  savePrefs()
}

export function toggleQuotaPolarity() {
  hubStore.quotaPolarity = hubStore.quotaPolarity === 'remaining' ? 'used' : 'remaining'
  savePrefs()
}

export function toggleCurrency() {
  hubStore.currency = hubStore.currency === 'USD' ? 'CNY' : 'USD'
  savePrefs()
}

export function setPetSkin(skinId: string) {
  hubStore.petSkin = skinId
  savePrefs()
  syncIslandAndPet()
}

export function resolvePetMood(inbox: InboxItem[], sessions: SessionItem[]): PetMood {
  if (hubStore.petSleep) return 'sleep'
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

function parseHostControlSettings(raw: JsonObject | null): HostControlSettings | null {
  if (raw == null) return null
  const pet = getObj(raw, 'pet')
  return {
    enabled: getBool(raw, 'enabled') ?? true,
    hudMode: getStr(raw, 'hudMode') ?? (getBool(raw, 'notch') ? 'notch' : 'bar'),
    position: getStr(raw, 'position') ?? 'top-center',
    edgeAutoOrient: getBool(raw, 'edgeAutoOrient') ?? true,
    privacyMode: getBool(raw, 'privacyMode') ?? false,
    opacity: getNum(raw, 'opacity') ?? 0.94,
    petEnabled: getBool(pet, 'enabled') ?? true,
    petSkin: getStr(pet, 'skin') ?? 'real',
    petSleep: getBool(pet, 'sleep') ?? false,
    petFlightMode: getStr(pet, 'flightMode') ?? 'calm',
  }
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
    const vst = getObj(p, 'vendorStatus')
    resets.push({
      provider: getStr(p, 'provider') ?? '',
      label: getStr(p, 'label') ?? (getStr(p, 'provider') ?? ''),
      consensus: getStr(cmp, 'consensus') ?? 'none',
      compareNote: getStr(cmp, 'note') ?? getStr(cmp, 'compareNote') ?? '',
      pendingTitle: getStr(firstPending, 'title') ?? '',
      pendingWindow: getStr(firstPending, 'windowText') ?? '',
      latestTitle: getStr(latest, 'title') ?? '',
      latestConfirmTime: getStr(latest, 'confirmTime') ?? '',
      vendorHealthy: getBool(vst, 'healthy'),
      vendorStatusText: getStr(vst, 'description') ?? '',
    })
  }

  const briefingObj = getObj(raw, 'briefing')
  const hotTopics: IntelHotTopic[] = []
  const rawHot = getArr<JsonObject>(briefingObj, 'hotTopics') ?? []
  for (let i = 0; i < rawHot.length && i < 10; i++) {
    const h = rawHot[i]
    hotTopics.push({
      rank: getNum(h, 'rank') ?? i + 1,
      title: getStr(h, 'title') ?? '',
      url: getStr(h, 'url') ?? '',
      source: getStr(h, 'sources') ?? 'aihot',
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
    standalone: false,
    fetchedAt: Date.now(),
    pendingCount: getNum(resetsObj, 'pendingCount') ?? 0,
    agreedCount: getNum(resetsObj, 'agreedCount') ?? 0,
    resets,
    hotTopics,
    freeCount: getNum(dealsObj, 'freeCount') ?? freeModels.length,
    freeModels,
    communityDeals,
    providersHealth,
  }
}

function mergeUsagePayloads(list: UsagePayload[]): UsagePayload | null {
  if (list.length === 0) return null
  if (list.length === 1) return list[0]
  const clientMap = new Map<string, UsageClientRow>()
  const modelMap = new Map<string, UsageModelRow>()
  let totalTokens = 0
  let inTokens = 0
  let outTokens = 0
  let cacheRead = 0
  let events = 0
  let costUsd = 0
  let cacheSavedUsd = 0
  let scanning = false

  for (let i = 0; i < list.length; i++) {
    const u = list[i]
    totalTokens += u.totalTokens
    inTokens += u.inTokens
    outTokens += u.outTokens
    cacheRead += u.cacheRead
    events += u.events
    costUsd += u.costUsd
    cacheSavedUsd += u.cacheSavedUsd
    if (u.scanning) scanning = true
    for (let j = 0; j < u.byClient.length; j++) {
      const r = u.byClient[j]
      const prev = clientMap.get(r.client)
      if (prev == null) clientMap.set(r.client, { ...r })
      else {
        prev.inTokens += r.inTokens
        prev.outTokens += r.outTokens
        prev.cacheRead += r.cacheRead
        prev.total += r.total
        prev.costUsd += r.costUsd
        prev.events += r.events
      }
    }
    for (let j = 0; j < u.byModel.length; j++) {
      const m = u.byModel[j]
      const prev = modelMap.get(m.model)
      if (prev == null) modelMap.set(m.model, { ...m })
      else {
        prev.inTokens += m.inTokens
        prev.outTokens += m.outTokens
        prev.cacheRead += m.cacheRead
        prev.total += m.total
        if (m.costUsd != null) prev.costUsd = (prev.costUsd ?? 0) + m.costUsd
      }
    }
  }

  return {
    period: list[0].period,
    scope: list[0].scope,
    totalTokens,
    inTokens,
    outTokens,
    cacheRead,
    events,
    costUsd,
    cacheSavedUsd,
    costBasis: 'multi-host',
    avgTtftMs: list[0].avgTtftMs,
    scanning,
    byClient: Array.from(clientMap.values()).sort((a, b) => b.total - a.total),
    byModel: Array.from(modelMap.values()).sort((a, b) => b.total - a.total),
  }
}

function mergeQuotasPayloads(list: Array<{ hostName: string; quotas: QuotasPayload }>): QuotasPayload | null {
  if (list.length === 0) return null
  if (list.length === 1) return list[0].quotas
  const clients: QuotaClientItem[] = []
  const providers: QuotaProviderItem[] = []
  let staleCount = 0
  for (let i = 0; i < list.length; i++) {
    const { hostName, quotas } = list[i]
    staleCount += quotas.staleCount
    for (let j = 0; j < quotas.clients.length; j++) {
      const c = quotas.clients[j]
      clients.push({ ...c, label: c.label !== '' ? `${hostName} · ${c.label}` : hostName })
    }
    for (let j = 0; j < quotas.providers.length; j++) {
      const p = quotas.providers[j]
      providers.push({ ...p, id: `${hostName}:${p.id}`, user: p.user !== '' ? `${hostName} · ${p.user}` : hostName })
    }
  }
  return { clients, providers, staleCount }
}

/**
 * 将多台主机的分桶快照按当前 hostScope ('all' | hostId) 投影到全局响应式视图。
 * 情报雷达永远保证可用（主机在线且非离线优先，否则自动无缝回落独立情报中心）。
 */
export function recomputeScopedView() {
  const scope = hubStore.hostScope
  const targetHosts =
    scope === 'all'
      ? hubStore.hosts
      : hubStore.hosts.filter((h) => h.hostId === scope)

  const inbox: InboxItem[] = []
  const sessions: SessionItem[] = []
  const bots: BotProfile[] = []
  const groups: GroupWorkspace[] = []
  const usageList: UsagePayload[] = []
  const quotasList: Array<{ hostName: string; quotas: QuotasPayload }> = []
  let bestHostIntel: IntelPayload | null = null

  for (let i = 0; i < targetHosts.length; i++) {
    const h = targetHosts[i]
    const snap = hubStore.hostData[h.hostId]
    if (snap == null) continue
    for (let j = 0; j < snap.inbox.length; j++) inbox.push({ ...snap.inbox[j], hostId: h.hostId, hostName: h.hostName })
    for (let j = 0; j < snap.sessions.length; j++) sessions.push({ ...snap.sessions[j], hostId: h.hostId, hostName: h.hostName })
    for (let j = 0; j < snap.bots.length; j++) bots.push({ ...snap.bots[j], hostId: h.hostId, hostName: h.hostName })
    for (let j = 0; j < snap.groups.length; j++) groups.push({ ...snap.groups[j], hostId: h.hostId, hostName: h.hostName })
    if (snap.usage != null) usageList.push(snap.usage)
    if (snap.quotas != null) quotasList.push({ hostName: h.hostName, quotas: snap.quotas })
    if (snap.intel != null && !snap.intel.offline && bestHostIntel == null) bestHostIntel = snap.intel
  }

  hubStore.inbox = inbox
  hubStore.sessions = sessions
  hubStore.bots = bots
  hubStore.groups = groups
  hubStore.usage = mergeUsagePayloads(usageList)
  hubStore.quotas = mergeQuotasPayloads(quotasList)
  hubStore.intel = bestHostIntel ?? hubStore.standaloneIntel

  const focusId = resolveTargetHostId()
  const focusSnap = focusId !== '' ? hubStore.hostData[focusId] : null
  if (focusSnap != null) {
    hubStore.todos = focusSnap.todos
    hubStore.notes = focusSnap.notes
  }
  syncIslandAndPet()
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return `${Math.round(n)}`
}

function syncIslandAndPet() {
  const decideCount = hubStore.inbox.filter((i) => i.group === 'decide').length
  const streamRunning = hubStore.activeStreams.filter((s) => s.status === 'running').length
  const runningCount = hubStore.sessions.filter((s) => s.state === 'running').length + streamRunning
  const openTodos = hubStore.todos.filter((t) => !t.done).length
  const top = hubStore.inbox.find((i) => i.group === 'decide')
  const onlineCount = hubStore.hosts.filter((h) => h.online).length
  hubStore.petMood = resolvePetMood(hubStore.inbox, hubStore.sessions)
  let headline = '独立模式 · 情报已就绪'
  if (hubStore.hosts.length > 0 && onlineCount === 0) {
    headline = '主机离线 · 重连中'
  } else if (top != null) {
    headline = top.reason
  } else if (runningCount > 0) {
    headline = `${runningCount} 个会话运行中`
  } else if (onlineCount > 0) {
    headline = onlineCount > 1 ? `${onlineCount} 台主机在线` : '主机在线 · 全部就绪'
  }

  // Build compact Agent glyph brief (e.g. "CL · CX · AG")
  const seenGlyphs: string[] = []
  for (let i = 0; i < hubStore.sessions.length && seenGlyphs.length < 3; i++) {
    const s = hubStore.sessions[i]
    if (s.state === 'running' || s.pending || hubStore.sessions.length <= 3) {
      const g = agentBrand(s.client).glyph
      if (!seenGlyphs.includes(g)) seenGlyphs.push(g)
    }
  }
  const agentsBrief = seenGlyphs.join(' · ')

  let tokenBrief = ''
  if (hubStore.usage != null && hubStore.usage.totalTokens > 0) {
    const costTxt = hubStore.currency === 'CNY'
      ? `¥${(hubStore.usage.costUsd * 7.25).toFixed(2)}`
      : `$${hubStore.usage.costUsd.toFixed(2)}`
    tokenBrief = `${formatCompactTokens(hubStore.usage.totalTokens)} · ${costTxt}`
  }

  let quotaBrief = ''
  const firstProv = hubStore.quotas?.providers?.[0]
  if (firstProv != null && firstProv.windows.length > 0) {
    const w = firstProv.windows[0]
    const pct = w.percent != null
      ? `${Math.round(hubStore.quotaPolarity === 'remaining' ? Math.max(0, 100 - w.percent) : w.percent)}%`
      : (w.display || '正常')
    quotaBrief = `${firstProv.name.slice(0, 10)} ${pct}`
  }

  let resetBrief = ''
  const pendingReset = (hubStore.intel?.resets ?? []).find((r) => r.pendingTitle !== '')
  if (pendingReset != null) {
    resetBrief = `官方预告 · ${pendingReset.label.slice(0, 10)} ${pendingReset.pendingWindow || pendingReset.pendingTitle}`
  }

  hubStore.island = {
    active: onlineCount > 0 || hubStore.islandOverlayEnabled,
    tightestLevel: decideCount > 0 ? 'warn' : (onlineCount > 0 ? 'ok' : 'idle'),
    runningCount,
    pendingCount: decideCount,
    headline,
    topAskId: top != null ? top.ref : '',
    topAskRiskRank: top != null ? top.risk.rank : 0,
    agentsBrief,
    tokenBrief,
    quotaBrief,
    resetBrief,
    overlayMode: hubStore.islandOverlayEnabled,
  }
  if (hubStore.localHudEnabled) {
    updateDynamicIsland(hubStore.island)
  }

  const badgeCount = decideCount > 0 ? decideCount : openTodos
  const petStatusText = decideCount > 0
    ? `${decideCount} 项待批`
    : (runningCount > 0
      ? `${runningCount} 运行中`
      : (openTodos > 0 ? `${openTodos} 项待办` : (hubStore.petSleep ? '打盹中' : '小鹊待命')))
  if (hubStore.localPetEnabled) {
    syncFloatingPet(hubStore.petSkin, hubStore.petMood, badgeCount, petStatusText)
  }
}

function hydrateActiveTurns(rawTurns: JsonObject[] | null) {
  if (!Array.isArray(rawTurns)) return
  for (let i = 0; i < rawTurns.length; i++) {
    const t = rawTurns[i]
    const sessionKey = getStr(t, 'sessionKey') ?? ''
    if (sessionKey === '') continue
    const existing = hubStore.activeStreams.find((s) => s.sessionKey === sessionKey)
    if (existing == null) {
      hubStore.activeStreams.push({
        sessionKey,
        groupId: getStr(t, 'groupId') ?? '',
        botId: getStr(t, 'botId') ?? '',
        instanceId: getStr(t, 'instanceId') ?? '',
        turnToken: getStr(t, 'turnToken') ?? '',
        status: getStr(t, 'status') ?? 'running',
        text: '',
        tools: [],
        latestSeq: 0,
      })
    } else if (existing.status !== 'running' && getStr(t, 'status') === 'running') {
      existing.status = 'running'
      existing.turnToken = getStr(t, 'turnToken') ?? existing.turnToken
    }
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
      loadGroupMessages(st.groupId, hubStore.activeGroupHostId || undefined)
    }
    syncIslandAndPet()
  }
}

function deriveRelayHttpBase(): string {
  for (let i = 0; i < hubStore.hosts.length; i++) {
    const cands = hubStore.hosts[i].candidates ?? []
    for (let j = 0; j < cands.length; j++) {
      const u = cands[j]
      if (u.includes('/v1/link')) {
        return u.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/v1\/link.*$/i, '')
      }
    }
  }
  return ''
}

export function loadStandaloneIntel(force: boolean = false, cb?: (ok: boolean) => void) {
  hubStore.intelLoading = true
  fetchStandaloneIntel({ force, relayHttpBase: deriveRelayHttpBase() })
    .then((payload) => {
      hubStore.standaloneIntel = payload
      recomputeScopedView()
      hubStore.intelLoading = false
      if (cb != null) cb(!payload.offline)
    })
    .catch(() => {
      hubStore.intelLoading = false
      if (cb != null) cb(false)
    })
}

export function initHubStore() {
  loadPrefs()
  hubStore.standaloneIntel = loadCachedStandaloneIntel()
  hubStore.intel = hubStore.standaloneIntel
  try {
    const raw = uni.getStorageSync(STORAGE_HOSTS_KEY) as string
    if (raw != null && raw !== '') {
      const list = JSON.parse(raw) as HostNode[]
      for (let i = 0; i < list.length; i++) {
        list[i].online = false
        list[i].connState = 'offline'
      }
      hubStore.hosts = list
      const savedActive = (uni.getStorageSync(STORAGE_ACTIVE_HOST_KEY) as string) || ''
      const savedScope = (uni.getStorageSync(STORAGE_HOST_SCOPE_KEY) as string) || 'all'
      if (list.length > 0) {
        hubStore.activeHostId = list.some((h) => h.hostId === savedActive) ? savedActive : list[0].hostId
        hubStore.hostScope = savedScope === 'all' || list.some((h) => h.hostId === savedScope) ? savedScope : 'all'
        list.forEach((h) => connectHostNode(h, '', null))
      }
    }
  } catch (_e) {}
  syncIslandAndPet()
  if (hubStore.hosts.length > 0 || hubStore.localHudEnabled) {
    startKeepaliveService()
  }
  loadStandaloneIntel(false)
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
    connState: 'connecting',
    activeTrack: '',
    latencyMs: 0,
    bootId: '',
    lastSeq: 0,
    pendingCount: 0,
    runningCount: 0,
  }
  connectHostNode(node, offer.otp, offer, (ok, err) => {
    if (ok) {
      const idx = hubStore.hosts.findIndex((h) => h.hostId === node.hostId)
      if (idx >= 0) hubStore.hosts[idx] = node
      else hubStore.hosts.push(node)
      hubStore.activeHostId = node.hostId
      hubStore.hostScope = hubStore.hosts.length === 1 ? node.hostId : hubStore.hostScope
      saveHosts()
      startKeepaliveService()
      refreshHostById(node.hostId, true)
    } else {
      hubStore.lastError = err
    }
    cb(ok, err)
  })
}

export function setHostScope(scope: string) {
  if (scope !== 'all' && !hubStore.hosts.some((h) => h.hostId === scope)) return
  hubStore.hostScope = scope
  if (scope !== 'all') hubStore.activeHostId = scope
  saveHosts()
  recomputeScopedView()
  if (scope === 'all') refreshAllHosts(false)
  else refreshHostById(scope, false)
}

export function switchHost(hostId: string) {
  setHostScope(hostId)
}

export function reconnectActiveHost(targetHostId?: string) {
  const hid = resolveTargetHostId(targetHostId)
  const node = hubStore.hosts.find((h) => h.hostId === hid)
  if (node == null) {
    uni.showToast({ title: '暂无已配对主机', icon: 'none' })
    return
  }
  connectHostNode(node, '', null, (ok, err) => {
    if (ok) uni.showToast({ title: `已连接 ${node.hostName}`, icon: 'none' })
    else uni.showToast({ title: err || '重连失败', icon: 'none' })
  })
}

export function removeHost(hostId: string) {
  disconnectHost(hostId)
  delete hubStore.hostData[hostId]
  hubStore.hosts = hubStore.hosts.filter((h) => h.hostId !== hostId)
  if (hubStore.activeHostId === hostId) {
    hubStore.activeHostId = hubStore.hosts.length > 0 ? hubStore.hosts[0].hostId : ''
  }
  if (hubStore.hostScope === hostId) {
    hubStore.hostScope = hubStore.hosts.length > 0 ? hubStore.hosts[0].hostId : 'all'
  }
  saveHosts()
  recomputeScopedView()
}

function connectHostNode(node: HostNode, otp: string, offer: PairingOffer | null, cb?: (ok: boolean, err: string) => void) {
  connectHost(
    node,
    otp,
    offer,
    (event, data) => {
      if (event === 'inbox.changed' || event === 'settings.changed') {
        refreshHostById(node.hostId, true)
      } else if (event === 'room.message') {
        if (hubStore.activeGroupId !== '' && getStr(data, 'groupId') === hubStore.activeGroupId) {
          loadGroupMessages(hubStore.activeGroupId, node.hostId)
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
      if (ok && cb == null) refreshHostById(node.hostId, true)
      if (cb != null) cb(ok, err)
    },
    (status: ConnectionStatus, err: string) => {
      if (node.hostId === resolveTargetHostId()) {
        hubStore.lastError = status === 'online' ? '' : err
      }
      syncIslandAndPet()
    },
  )
}

export function refreshHostById(hostId: string, force: boolean = false) {
  const conn = connections.get(hostId)
  if (conn == null || !conn.connected) return
  const node = hubStore.hosts.find((h) => h.hostId === hostId)
  const reqId = (snapshotReqSeqByHost.get(hostId) ?? 0) + 1
  snapshotReqSeqByHost.set(hostId, reqId)
  hubStore.loading = true
  conn.rpc(
    'hud.snapshot',
    { period: hubStore.usagePeriod, scope: hubStore.usageScope, force },
    (ok, res, err) => {
      if (snapshotReqSeqByHost.get(hostId) !== reqId) return
      hubStore.loading = false
      if (!ok || res == null) {
        if (err !== '') hubStore.lastError = err
        return
      }
      hubStore.lastError = ''
      hubStore.lastSnapshotAt = Date.now()
      const prevInbox = hubStore.hostData[hostId]?.inbox ?? []
      const prevIds = new Set(prevInbox.map((x) => x.id))

      const inboxItems = getArr<InboxItem>(res, 'inbox.items') ?? []
      const sessions = getArr<SessionItem>(res, 'sessions') ?? []
      const bots = getArr<BotProfile>(res, 'bots') ?? []
      const groups = getArr<GroupWorkspace>(res, 'groups') ?? []
      const quotas = parseQuotasPayload(getObj(res, 'quotas'))
      const usage = parseUsagePayload(getObj(res, 'tokens'), hubStore.usagePeriod, hubStore.usageScope)
      const intel = parseIntelPayload(getObj(res, 'intel'))
      const todos = getArr<TodoItem>(res, 'todos.items') ?? []
      const notes = getArr<NoteItem>(res, 'notes.items') ?? []
      const settings = parseHostControlSettings(getObj(res, 'settings'))

      hubStore.hostData[hostId] = {
        hostId,
        hostName: node?.hostName ?? hostId,
        inbox: inboxItems,
        sessions,
        bots,
        groups,
        quotas,
        usage,
        intel,
        todos,
        notes,
        settings,
        lastSnapshotAt: Date.now(),
      }
      if (node != null) {
        node.pendingCount = inboxItems.filter((x) => x.group === 'decide').length
        node.runningCount = sessions.filter((s) => s.state === 'running').length
      }
      hydrateActiveTurns(getArr<JsonObject>(res, 'activeTurns'))

      const topNew = inboxItems.find((i) => i.group === 'decide' && !prevIds.has(i.id))
      if (topNew != null) {
        postApprovalNotification(topNew)
        pushWristDigest(encodeClientWristDigest(topNew))
      }
      recomputeScopedView()
    },
  )
}

export function refreshAllHosts(force: boolean = false) {
  for (let i = 0; i < hubStore.hosts.length; i++) {
    const h = hubStore.hosts[i]
    if (h.online) refreshHostById(h.hostId, force)
  }
}

export function refreshActiveHost(force: boolean = false) {
  if (hubStore.hostScope === 'all') {
    refreshAllHosts(force)
    return
  }
  const hid = resolveTargetHostId()
  if (hid !== '') refreshHostById(hid, force)
}

export function updateRemoteHostControl(
  hostId: string,
  patch: JsonObject,
  cb?: (ok: boolean, err: string) => void,
) {
  const conn = getOnlineConn(true, hostId)
  if (conn == null) {
    if (cb != null) cb(false, '主机离线')
    return
  }
  conn.rpc('host.control', patch, (ok, res, err) => {
    const bizOk = ok && getBool(res, 'ok') !== false
    if (bizOk && res != null) {
      const nextSettings = parseHostControlSettings(getObj(res, 'settings'))
      if (nextSettings != null && hubStore.hostData[hostId] != null) {
        hubStore.hostData[hostId].settings = nextSettings
      }
    }
    if (cb != null) cb(bizOk, !ok ? err : (getStr(res, 'error') ?? ''))
  })
}

export function syncPcCollab(hostId?: string, cb?: (ok: boolean, summary: string) => void) {
  const hid = resolveTargetHostId(hostId)
  const conn = getOnlineConn(true, hid)
  if (conn == null) {
    if (cb != null) cb(false, '主机离线')
    return
  }
  conn.rpc('collab.sync_pc', {}, (ok, res, err) => {
    if (ok && res != null) {
      const impB = getNum(res, 'importedBots') ?? 0
      const impG = getNum(res, 'importedGroups') ?? 0
      const pushB = getNum(res, 'pushedBots') ?? 0
      const pushG = getNum(res, 'pushedGroups') ?? 0
      refreshHostById(hid, true)
      if (cb != null) cb(true, `已同步 · 导入 ${impB} Bot / ${impG} 群 · 推送 ${pushB} / ${pushG}`)
    } else if (cb != null) {
      cb(false, err || '同步失败')
    }
  })
}

export function openOrCreateBotDm(botId: string, hostId?: string, cb?: (ok: boolean, groupId: string, err: string) => void) {
  const hid = resolveTargetHostId(hostId)
  const conn = getOnlineConn(true, hid)
  if (conn == null) {
    if (cb != null) cb(false, '', '主机离线')
    return
  }
  conn.rpc('groups.dm', { botId }, (ok, res, err) => {
    if (ok && res != null) {
      const gid = getStr(res, 'group.id') ?? ''
      if (gid !== '') {
        hubStore.activeGroupId = gid
        hubStore.activeGroupHostId = hid
        refreshHostById(hid, true)
      }
      if (cb != null) cb(gid !== '', gid, '')
    } else if (cb != null) {
      cb(false, '', err || '打开私聊失败')
    }
  })
}

export function loadComputeUsage(period: string, scope: string) {
  hubStore.usagePeriod = period
  hubStore.usageScope = scope
  if (hubStore.hostScope === 'all') {
    for (let i = 0; i < hubStore.hosts.length; i++) {
      const h = hubStore.hosts[i]
      const c = connections.get(h.hostId)
      if (c != null && c.connected) {
        c.rpc('compute.usage', { period, scope }, (ok, res) => {
          if (ok && res != null && hubStore.hostData[h.hostId] != null) {
            hubStore.hostData[h.hostId].usage = parseUsagePayload(res, period, scope)
            recomputeScopedView()
          }
        })
      }
    }
    return
  }
  const hid = resolveTargetHostId()
  const conn = getOnlineConn(true, hid)
  if (conn == null) return
  conn.rpc('compute.usage', { period, scope }, (ok, res, err) => {
    if (ok && res != null) {
      if (hubStore.hostData[hid] != null) hubStore.hostData[hid].usage = parseUsagePayload(res, period, scope)
      recomputeScopedView()
    } else if (err !== '') {
      uni.showToast({ title: err, icon: 'none' })
    }
  })
}

export function refreshComputeQuotas(cb?: (ok: boolean) => void) {
  const hid = resolveTargetHostId()
  const conn = getOnlineConn(true, hid)
  if (conn == null) {
    if (cb != null) cb(false)
    return
  }
  conn.rpc('compute.quotas', {}, (ok, res, err) => {
    if (ok && res != null) {
      if (hubStore.hostData[hid] != null) hubStore.hostData[hid].quotas = parseQuotasPayload(res)
      recomputeScopedView()
    } else if (err !== '') {
      uni.showToast({ title: err, icon: 'none' })
    }
    if (cb != null) cb(ok)
  })
}

export function refreshComputeIntel(force: boolean = false, cb?: (ok: boolean) => void) {
  const hid = resolveTargetHostId()
  const conn = connections.get(hid)
  if (conn != null && conn.connected) {
    hubStore.intelLoading = true
    conn.rpc('compute.intel', { force }, (ok, res) => {
      hubStore.intelLoading = false
      const parsed = ok && res != null ? parseIntelPayload(res) : null
      if (parsed != null && !parsed.offline) {
        if (hubStore.hostData[hid] != null) hubStore.hostData[hid].intel = parsed
        recomputeScopedView()
        if (cb != null) cb(true)
        return
      }
      // 主机处于离线情报模式时，无缝回落移动端独立情报引擎
      loadStandaloneIntel(force, cb)
    })
    return
  }
  // 0 台主机或全部离线：直接走移动端/小程序独立情报引擎
  loadStandaloneIntel(force, cb)
}

export function loadGroupMessages(groupId: string, hostId?: string) {
  if (groupId === '') return
  const hid = hostId || hubStore.activeGroupHostId || resolveTargetHostId()
  const conn = getOnlineConn(false, hid)
  if (conn == null) return
  const ticket = ++roomLoadSeq
  conn.rpc('groups.messages', { groupId, limit: 120 }, (ok, res) => {
    if (ticket !== roomLoadSeq) return
    if (ok && res != null && hubStore.activeGroupId === groupId) {
      hubStore.roomMessages = getArr<RoomMessage>(res, 'messages') ?? []
    }
  })
}

export function sendGroupMessage(
  params: { groupId: string; text: string; modelOverride?: string; hostId?: string },
  cb: (ok: boolean, err: string) => void,
) {
  const hid = params.hostId || hubStore.activeGroupHostId || resolveTargetHostId()
  const conn = getOnlineConn(true, hid)
  if (conn == null) {
    cb(false, '主机离线')
    return
  }
  conn.rpc(
    'groups.post',
    {
      groupId: params.groupId,
      senderKind: 'user',
      senderId: 'owner',
      mode: 'invite',
      dispatch: true,
      modelOverride: params.modelOverride && params.modelOverride !== 'cli-default' ? params.modelOverride : undefined,
      text: params.text,
    },
    (ok, _res, err) => {
      if (ok) loadGroupMessages(params.groupId, hid)
      cb(ok, err)
    },
  )
}

export function loadSessionTree(hostId?: string) {
  const conn = getOnlineConn(false, hostId)
  if (conn == null) return
  conn.rpc('sessions.tree', {}, (ok, res) => {
    if (ok && res != null) {
      hubStore.sessionTree = getArr<SessionTreeNode>(res, 'tree') ?? []
    }
  })
}

export function cancelActiveStream(sessionKey: string, turnToken: string) {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('agent.cancel', { sessionKey, turnToken }, (ok, res, err) => {
    const bizOk = ok && getBool(res, 'ok') !== false
    if (!bizOk) {
      uni.showToast({ title: (!ok ? err : getStr(res, 'error')) || '取消失败', icon: 'none' })
    }
  })
}

export function steerActiveStream(sessionKey: string, prompt: string, mode: string = 'queue') {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('agent.steer', { sessionKey, prompt, mode }, (ok, res, err) => {
    const bizOk = ok && getBool(res, 'ok') !== false
    if (!bizOk) {
      uni.showToast({ title: (!ok ? err : getStr(res, 'error')) || '插话失败', icon: 'none' })
    }
  })
}

export function loadPetWorkshop(hostId?: string) {
  const hid = resolveTargetHostId(hostId)
  const conn = getOnlineConn(false, hid)
  if (conn == null) return
  conn.rpc('pet.packs', {}, (ok, res) => {
    if (ok && res != null) hubStore.petPacks = getArr<PetPackItem>(res, 'packs') ?? []
  })
  conn.rpc('pet.chat.history', {}, (ok, res) => {
    if (ok && res != null) hubStore.petChat = getArr<PetChatMessage>(res, 'messages') ?? []
  })
  conn.rpc('todos.list', {}, (ok, res) => {
    if (ok && res != null) {
      const items = getArr<TodoItem>(res, 'items') ?? []
      hubStore.todos = items
      if (hubStore.hostData[hid] != null) hubStore.hostData[hid].todos = items
    }
  })
  conn.rpc('notes.list', { archived: false }, (ok, res) => {
    if (ok && res != null) {
      const items = getArr<NoteItem>(res, 'items') ?? []
      hubStore.notes = items
      if (hubStore.hostData[hid] != null) hubStore.hostData[hid].notes = items
    }
  })
}

export function sendPetMessage(text: string, cb?: (ok: boolean, action: string | null) => void) {
  const conn = getOnlineConn(true)
  if (conn == null) {
    if (cb != null) cb(false, null)
    return
  }
  conn.rpc('pet.chat.send', { text }, (ok, res, err) => {
    if (ok && res != null) {
      hubStore.petChat = getArr<PetChatMessage>(res, 'messages') ?? []
      const act = getStr(res, 'action')
      if (cb != null) cb(true, act)
    } else {
      if (err !== '') uni.showToast({ title: err, icon: 'none' })
      if (cb != null) cb(false, null)
    }
  })
}

export function clearPetChat() {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('pet.chat.clear', {}, (ok) => {
    if (ok) {
      hubStore.petChat = []
      uni.showToast({ title: '已清空', icon: 'none' })
    }
  })
}

export function addHubTodo(text: string, cb?: (ok: boolean) => void) {
  const conn = getOnlineConn(true)
  if (conn == null) {
    if (cb != null) cb(false)
    return
  }
  conn.rpc('todos.add', { text }, (ok, res, err) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
    else if (err !== '') uni.showToast({ title: err, icon: 'none' })
    if (cb != null) cb(ok)
  })
}

export function toggleHubTodo(id: string) {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('todos.toggle', { id }, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
}

export function deleteHubTodo(id: string) {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('todos.delete', { id }, (ok, res) => {
    if (ok && res != null) hubStore.todos = getArr<TodoItem>(res, 'items') ?? []
  })
}

export function addHubNote(body: string, cb?: (ok: boolean) => void) {
  const conn = getOnlineConn(true)
  if (conn == null) {
    if (cb != null) cb(false)
    return
  }
  conn.rpc('notes.add', { body }, (ok, res, err) => {
    if (ok && res != null) hubStore.notes = getArr<NoteItem>(res, 'items') ?? []
    else if (err !== '') uni.showToast({ title: err, icon: 'none' })
    if (cb != null) cb(ok)
  })
}

export function deleteHubNote(id: string) {
  const conn = getOnlineConn(true)
  if (conn == null) return
  conn.rpc('notes.delete', { id }, (ok, res) => {
    if (ok && res != null) hubStore.notes = getArr<NoteItem>(res, 'items') ?? []
  })
}

export function answerInboxAsk(
  item: InboxItem,
  value: string,
  feedback: string = '',
  biometricVerified: boolean = false,
  cb?: (ok: boolean, err: string) => void,
) {
  const hid = item.hostId || resolveTargetHostId()
  const conn = getOnlineConn(true, hid)
  if (conn == null) {
    if (cb != null) cb(false, '主机离线')
    return
  }
  conn.rpc(
    'inbox.answer',
    {
      id: item.id,
      ref: item.ref,
      value,
      feedback,
      by: 'mobile',
      biometricVerified,
    },
    (ok, res, err) => {
      const bizOk = ok && getBool(res, 'ok') !== false
      const bizErr = !ok ? err : (getStr(res, 'error') ?? '')
      if (bizOk) {
        const snap = hubStore.hostData[hid]
        if (snap != null) {
          snap.inbox = snap.inbox.filter((x) => x.id !== item.id)
        }
        recomputeScopedView()
      } else if (getStr(res, 'code') === 'ALREADY_ANSWERED') {
        refreshHostById(hid, true)
      }
      if (cb != null) cb(bizOk, bizErr)
    },
  )
}
