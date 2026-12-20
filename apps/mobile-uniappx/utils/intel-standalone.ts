// 移动端与小程序独立情报引擎：不依赖 PC 主机连接即可运行 8 家供应商重置与状态监控、AI 热点与免费模型清单
import type { IntelDealItem, IntelHealthItem, IntelHotTopic, IntelPayload, IntelResetProvider, JsonObject } from './hub-protocol'
import { getArr, getBool, getNum, getObj, getStr } from './hub-protocol'

const STORAGE_INTEL_KEY = 'magpie_standalone_intel_v2'
const STORAGE_RELAY_INTEL_URL = 'magpie_standalone_intel_url_v1'
const CACHE_TTL_MS = 5 * 60_000

export const MONITORED_PROVIDERS: ReadonlyArray<{ provider: string; label: string; short: string }> = [
  { provider: 'antigravity', label: 'Antigravity (AGY)', short: 'AGY' },
  { provider: 'codex', label: 'OpenAI Codex', short: 'Codex' },
  { provider: 'claude', label: 'Anthropic Claude', short: 'Claude' },
  { provider: 'minimax', label: 'MiniMax', short: 'MiniMax' },
  { provider: 'grok', label: 'Grok Bot', short: 'Grok' },
  { provider: 'kimi', label: 'Moonshot Kimi', short: 'Kimi' },
  { provider: 'copilot', label: 'GitHub Copilot', short: 'Copilot' },
  { provider: 'cursor', label: 'Cursor', short: 'Cursor' },
]

export function buildBaselineIntelPayload(): IntelPayload {
  return {
    enabled: true,
    offline: true,
    standalone: true,
    fetchedAt: 0,
    pendingCount: 0,
    agreedCount: 0,
    resets: MONITORED_PROVIDERS.map((m): IntelResetProvider => ({
      provider: m.provider,
      label: m.label,
      consensus: 'none',
      compareNote: '点击刷新获取最新重置与状态',
      pendingTitle: '',
      pendingWindow: '',
      latestTitle: '',
      latestConfirmTime: '',
      vendorHealthy: null,
      vendorStatusText: '',
    })),
    hotTopics: [],
    freeCount: 0,
    freeModels: [],
    communityDeals: [],
    providersHealth: [
      { id: 'aihot', name: 'AIHOT 重置与热点', status: 'idle', latencyMs: null, itemCount: 0 },
      { id: 'vendor-status', name: '官方状态 (5家)', status: 'idle', latencyMs: null, itemCount: 0 },
      { id: 'openrouter', name: 'OpenRouter :free', status: 'idle', latencyMs: null, itemCount: 0 },
    ],
  }
}

export function loadCachedStandaloneIntel(): IntelPayload {
  try {
    const raw = uni.getStorageSync(STORAGE_INTEL_KEY) as string
    if (raw) {
      const parsed = JSON.parse(raw) as IntelPayload
      if (parsed && Array.isArray(parsed.resets) && parsed.resets.length >= 8) {
        return parsed
      }
    }
  } catch (_e) {}
  return buildBaselineIntelPayload()
}

export function saveCachedStandaloneIntel(payload: IntelPayload): void {
  try {
    uni.setStorageSync(STORAGE_INTEL_KEY, JSON.stringify(payload))
  } catch (_e) {}
}

export function getCustomIntelUrl(): string {
  try {
    const g = typeof globalThis !== 'undefined' ? (globalThis as Record<string, unknown>) : null
    const override = g != null ? g['__MAGPIE_INTEL_URL__'] : null
    if (typeof override === 'string' && override.trim() !== '') return override.trim()
    const saved = uni.getStorageSync(STORAGE_RELAY_INTEL_URL) as string
    return typeof saved === 'string' ? saved.trim() : ''
  } catch (_e) {
    return ''
  }
}

export function setCustomIntelUrl(url: string): void {
  try {
    uni.setStorageSync(STORAGE_RELAY_INTEL_URL, url.trim())
  } catch (_e) {}
}

function httpRequest(
  url: string,
  method: 'GET' | 'POST' = 'GET',
  data?: unknown,
  header?: Record<string, string>,
  timeout: number = 5500,
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    uni.request({
      url,
      method,
      data: data as any,
      header: header ?? {},
      timeout,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, data: res.data })
        } else {
          reject(new Error(`HTTP ${res.statusCode}`))
        }
      },
      fail: (err) => reject(new Error(err?.errMsg || 'network error')),
    })
  })
}

function parseRelayIntelJson(raw: JsonObject): IntelPayload {
  const resetsRaw = getArr<JsonObject>(raw, 'resets') ?? []
  const resets: IntelResetProvider[] = MONITORED_PROVIDERS.map((m) => {
    const hit = resetsRaw.find((r) => getStr(r, 'provider') === m.provider)
    return {
      provider: m.provider,
      label: getStr(hit, 'label') ?? m.label,
      consensus: getStr(hit, 'consensus') ?? 'none',
      compareNote: getStr(hit, 'compareNote') ?? '',
      pendingTitle: getStr(hit, 'pendingTitle') ?? '',
      pendingWindow: getStr(hit, 'pendingWindow') ?? '',
      latestTitle: getStr(hit, 'latestTitle') ?? '',
      latestConfirmTime: getStr(hit, 'latestConfirmTime') ?? '',
      vendorHealthy: getBool(hit, 'vendorHealthy'),
      vendorStatusText: getStr(hit, 'vendorStatusText') ?? '',
    }
  })

  const hotTopics: IntelHotTopic[] = (getArr<JsonObject>(raw, 'hotTopics') ?? []).map((h, i) => ({
    rank: getNum(h, 'rank') ?? i + 1,
    title: getStr(h, 'title') ?? '',
    url: getStr(h, 'url') ?? '',
    source: getStr(h, 'source') ?? 'aihot',
  })).filter((h) => h.title !== '')

  const freeModels: IntelDealItem[] = (getArr<JsonObject>(raw, 'freeModels') ?? []).map((d, i) => ({
    id: getStr(d, 'id') ?? String(i),
    name: getStr(d, 'name') ?? '',
    provider: getStr(d, 'provider') ?? 'openrouter',
    contextLength: getNum(d, 'contextLength'),
    source: getStr(d, 'source') ?? 'openrouter',
  }))

  const health: IntelHealthItem[] = [
    { id: 'relay-intel', name: '独立云端情报网关', status: 'online', latencyMs: null, itemCount: resets.length + hotTopics.length },
  ]

  return {
    enabled: true,
    offline: false,
    standalone: true,
    fetchedAt: getNum(raw, 'fetchedAt') ?? Date.now(),
    pendingCount: getNum(raw, 'pendingCount') ?? resets.filter((r) => r.pendingTitle !== '').length,
    agreedCount: getNum(raw, 'agreedCount') ?? resets.filter((r) => r.vendorHealthy === true || r.latestTitle !== '').length,
    resets,
    hotTopics,
    freeCount: getNum(raw, 'freeCount') ?? freeModels.length,
    freeModels,
    communityDeals: [],
    providersHealth: health,
  }
}

async function fetchDirectNativeIntel(): Promise<IntelPayload> {
  const t0 = Date.now()
  const resetTools: Array<[string, string]> = [
    ['antigravity', 'aihot_get_antigravity_resets'],
    ['codex', 'aihot_get_codex_resets'],
    ['claude', 'aihot_get_claude_resets'],
    ['minimax', 'aihot_get_minimax_resets'],
    ['grok', 'aihot_get_grok_bot_resets'],
  ]
  const statusUrls: Array<[string, string]> = [
    ['codex', 'https://status.openai.com/api/v2/summary.json'],
    ['claude', 'https://status.anthropic.com/api/v2/summary.json'],
    ['kimi', 'https://status.moonshot.cn/api/v2/summary.json'],
    ['copilot', 'https://www.githubstatus.com/api/v2/summary.json'],
    ['cursor', 'https://status.cursor.com/api/v2/summary.json'],
  ]

  const callAihot = async (toolName: string): Promise<string> => {
    const res = await httpRequest(
      'https://aihot.news/api/mcp',
      'POST',
      { jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: toolName, arguments: {} } },
      { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    )
    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim()
      const payload = s.startsWith('data:') ? s.slice(5).trim() : (s.startsWith('{') ? s : '')
      if (!payload || payload === '[DONE]') continue
      try {
        const j = JSON.parse(payload) as JsonObject
        const content = getArr<JsonObject>(j, 'result.content')
        if (content != null) {
          return content.map((c) => getStr(c, 'text') ?? '').join('\n')
        }
      } catch (_e) {}
    }
    return ''
  }

  const aiMap = new Map<string, { pendingTitle: string; pendingWindow: string; latestTitle: string; latestConfirmTime: string }>()
  const stMap = new Map<string, { healthy: boolean; desc: string }>()
  const hotTopics: IntelHotTopic[] = []
  const freeModels: IntelDealItem[] = []
  let anyOnline = false

  await Promise.all([
    ...resetTools.map(async ([prov, tool]) => {
      try {
        const md = await callAihot(tool)
        if (!md) return
        anyOnline = true
        const pM = /##\s*正在等待生效[\s\S]*?-\s*【[^】]+】([^\n]+)/.exec(md)
        const rM = /##\s*最近[\s\S]*?-\s*【[^】]+】([^\n]+)/.exec(md)
        const wM = /预计：([^\n]+)/.exec(md)
        const cM = /确认帖：([^\n]+)/.exec(md)
        aiMap.set(prov, {
          pendingTitle: pM ? pM[1].trim() : '',
          pendingWindow: wM ? wM[1].trim() : '',
          latestTitle: rM ? rM[1].trim() : '',
          latestConfirmTime: cM ? cM[1].trim() : '',
        })
      } catch (_e) {}
    }),
    ...statusUrls.map(async ([prov, url]) => {
      try {
        const r = await httpRequest(url, 'GET')
        const j = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as JsonObject
        const ind = getStr(j, 'status.indicator') ?? 'unknown'
        const desc = getStr(j, 'status.description') ?? 'Unknown'
        stMap.set(prov, { healthy: ind === 'none', desc })
        anyOnline = true
      } catch (_e) {}
    }),
    (async () => {
      try {
        const md = await callAihot('aihot_get_hot_topics')
        if (!md) return
        anyOnline = true
        const re = /第\s*(\d+)\s*名：\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g
        let m: RegExpExecArray | null
        while ((m = re.exec(md)) !== null && hotTopics.length < 10) {
          hotTopics.push({ rank: Number(m[1]), title: m[2].trim(), url: m[3].trim(), source: 'aihot' })
        }
      } catch (_e) {}
    })(),
    (async () => {
      try {
        const r = await httpRequest('https://openrouter.ai/api/v1/models', 'GET')
        const j = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as JsonObject
        const list = getArr<JsonObject>(j, 'data') ?? []
        for (let i = 0; i < list.length && freeModels.length < 16; i++) {
          const item = list[i]
          const id = getStr(item, 'id') ?? ''
          if (!id || id === 'openrouter/auto') continue
          const p0 = getStr(item, 'pricing.prompt') === '0' || getNum(item, 'pricing.prompt') === 0
          if (id.endsWith(':free') || p0) {
            freeModels.push({
              id,
              name: getStr(item, 'name') ?? id,
              provider: id.split('/')[0] || 'openrouter',
              contextLength: getNum(item, 'context_length'),
              source: 'openrouter',
            })
          }
        }
        if (freeModels.length > 0) anyOnline = true
      } catch (_e) {}
    })(),
  ])

  const latency = Date.now() - t0
  const resets: IntelResetProvider[] = MONITORED_PROVIDERS.map((m) => {
    const ai = aiMap.get(m.provider)
    const st = stMap.get(m.provider)
    return {
      provider: m.provider,
      label: m.label,
      consensus: ai ? (ai.pendingTitle ? 'ahead' : 'single') : (st ? (st.healthy ? 'status-ok' : 'status-degraded') : 'none'),
      compareNote: st ? (st.healthy ? `官方正常 · ${st.desc}` : `官方异常 · ${st.desc}`) : (ai ? 'AIHOT 独立直连' : ''),
      pendingTitle: ai?.pendingTitle ?? '',
      pendingWindow: ai?.pendingWindow ?? '',
      latestTitle: ai?.latestTitle ?? '',
      latestConfirmTime: ai?.latestConfirmTime ?? '',
      vendorHealthy: st ? st.healthy : null,
      vendorStatusText: st ? st.desc : '',
    }
  })

  return {
    enabled: true,
    offline: !anyOnline,
    standalone: true,
    fetchedAt: Date.now(),
    pendingCount: resets.filter((r) => r.pendingTitle !== '').length,
    agreedCount: resets.filter((r) => r.vendorHealthy === true || r.latestTitle !== '').length,
    resets,
    hotTopics,
    freeCount: freeModels.length,
    freeModels,
    communityDeals: [],
    providersHealth: [
      { id: 'aihot', name: 'AIHOT 重置与热点', status: aiMap.size > 0 || hotTopics.length > 0 ? 'online' : 'offline', latencyMs: latency, itemCount: aiMap.size + hotTopics.length },
      { id: 'vendor-status', name: '官方状态 (5家)', status: stMap.size > 0 ? 'online' : 'offline', latencyMs: latency, itemCount: stMap.size },
      { id: 'openrouter', name: 'OpenRouter :free', status: freeModels.length > 0 ? 'online' : 'offline', latencyMs: latency, itemCount: freeModels.length },
    ],
  }
}

/**
 * 独立拉取情报（0 主机配对时也能工作）：
 * 1. 若配置了中继 /v1/intel 地址，优先走带 CORS 与 10m 缓存的统一接口；
 * 2. 原生 App / 微信小程序直接并发访问公开数据源；
 * 3. H5 端未配置中继 URL 且非主动刷新时，返回本地缓存 + 8 家基准列表，避免浏览器跨域控制台红字。
 */
export async function fetchStandaloneIntel(opts: { force?: boolean; relayHttpBase?: string } = {}): Promise<IntelPayload> {
  const cached = loadCachedStandaloneIntel()
  const now = Date.now()
  if (!opts.force && cached.fetchedAt && cached.fetchedAt > 0 && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached
  }

  const relayUrl = (opts.relayHttpBase || getCustomIntelUrl()).trim().replace(/\/+$/, '')
  if (relayUrl !== '') {
    try {
      const target = relayUrl.endsWith('/v1/intel') ? relayUrl : `${relayUrl}/v1/intel`
      const url = opts.force ? `${target}?force=1` : target
      const r = await httpRequest(url, 'GET', undefined, undefined, 7000)
      const obj = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as JsonObject
      if (obj && getBool(obj, 'ok') !== false) {
        const parsed = parseRelayIntelJson(obj)
        saveCachedStandaloneIntel(parsed)
        return parsed
      }
    } catch (_e) {
      // 回落到本地缓存或直连
    }
  }

  // #ifdef H5
  if (!opts.force) {
    return cached
  }
  // #endif

  const live = await fetchDirectNativeIntel()
  if (!live.offline) {
    saveCachedStandaloneIntel(live)
    return live
  }
  return cached.fetchedAt && cached.fetchedAt > 0 ? cached : live
}
