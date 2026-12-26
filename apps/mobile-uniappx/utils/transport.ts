import { getBool, getNum, getObj, getStr } from './hub-protocol'
import type { ConnectionStatus, HostNode, JsonObject, PairingOffer } from './hub-protocol'
import {
  createEphemeralKey,
  deriveChannelFromHandshake,
  ensureClientIdentity,
  openFrame,
  sealFrame,
} from '@/uni_modules/magpie-crypto-uts'

export type RpcCallback = (ok: boolean, result: JsonObject | null, errorMsg: string) => void

export type EventListener = (event: string, data: JsonObject) => void

const DEFAULT_WEIXIN_RELAY = 'wss://relay.scale-os.hongmaple.top/v1/link'
const STORAGE_MP_LOCAL_DEV_KEY = 'magpie_mp_local_dev_fallback_v1'
const CANDIDATE_TIMEOUT_MS = 7000
const FALLBACK_TIMEOUT_MS = 8000
const RPC_TIMEOUT_MS = 15000
const HEARTBEAT_INTERVAL_MS = 25000
const RECONNECT_BASE_MS = 1500
const RECONNECT_MAX_MS = 20000

function safeParseJson(raw: string): JsonObject | null {
  try {
    const parsed = JSON.parse(raw)
    return parsed != null && typeof parsed === 'object' ? (parsed as JsonObject) : null
  } catch (_e) {
    return null
  }
}

/**
 * 仅在微信小程序开发版/开发者工具（envVersion === 'develop'）返回 true；
 * 体验版（trial）与正式版（release）永远返回 false，确保生产严守 wss:// 合规红线。
 */
export function isWeixinDevelopEnv(): boolean {
  // #ifdef MP-WEIXIN
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function') {
      const info = wx.getAccountInfoSync()
      const envVer = info?.miniProgram?.envVersion ?? ''
      return envVer === 'develop'
    }
  } catch (_e) {}
  return false
  // #endif
  // #ifndef MP-WEIXIN
  return false
  // #endif
}

export function getWeixinLocalDevFallback(): boolean {
  if (!isWeixinDevelopEnv()) return false
  try {
    const raw = uni.getStorageSync(STORAGE_MP_LOCAL_DEV_KEY)
    return raw === true || raw === '1' || raw === 'true'
  } catch (_e) {
    return false
  }
}

export function setWeixinLocalDevFallback(enabled: boolean): boolean {
  if (!isWeixinDevelopEnv()) return false
  const next = Boolean(enabled)
  try {
    uni.setStorageSync(STORAGE_MP_LOCAL_DEV_KEY, next ? '1' : '0')
  } catch (_e) {}
  return next
}

type ClassifiedEndpoint = {
  url: string
  track: string
  trackLabel: string
  priority: number
  isRelay: boolean
}

type PendingEntry = {
  cb: RpcCallback
  timer: ReturnType<typeof setTimeout>
}

function classifyEndpoint(url: string): ClassifiedEndpoint {
  const lower = url.toLowerCase()
  const isRelay = lower.includes('/v1/link')
  if (lower.includes('127.0.0.1') || lower.includes('localhost')) {
    return { url, track: 'loopback', trackLabel: '本机回环', priority: 90, isRelay }
  }
  if (isRelay) {
    return { url, track: 'relay', trackLabel: 'E2EE 中继', priority: 40, isRelay: true }
  }
  if (lower.includes('.ts.net') || /:\/\/100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(lower)) {
    return { url, track: 'tailscale', trackLabel: 'Tailscale', priority: 20, isRelay: false }
  }
  if (/:\/\/(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(lower)) {
    return { url, track: 'lan', trackLabel: 'LAN 直连', priority: 10, isRelay: false }
  }
  return { url, track: 'tunnel', trackLabel: '公网隧道', priority: 30, isRelay: false }
}

export class HostConnection {
  host: HostNode
  socket: SocketTask | null = null
  connected: boolean = false
  spliceId: string = ''
  sessionId: string = ''
  rpcSeq: number = 0
  pending: Map<number, PendingEntry> = new Map()
  onEvent: EventListener | null = null
  onStatusChange: ((status: ConnectionStatus, err: string) => void) | null = null
  private disposed: boolean = false
  private reconnectAttempts: number = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private allowAutoReconnect: boolean = false
  private activeRaceTasks: SocketTask[] = []
  private raceTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    host: HostNode,
    onEvent: EventListener | null,
    onStatusChange: ((status: ConnectionStatus, err: string) => void) | null = null,
  ) {
    this.host = host
    this.onEvent = onEvent
    this.onStatusChange = onStatusChange
  }

  private setStatus(status: ConnectionStatus, err: string = '') {
    this.host.connState = status
    this.host.online = status === 'online'
    this.host.lastError = err
    if (this.onStatusChange != null) this.onStatusChange(status, err)
  }

  private clearTimers() {
    if (this.raceTimer != null) {
      clearTimeout(this.raceTimer)
      this.raceTimer = null
    }
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.heartbeatTimer != null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private rejectAllPending(reason: string) {
    const entries = Array.from(this.pending.values())
    this.pending.clear()
    for (let i = 0; i < entries.length; i++) {
      clearTimeout(entries[i].timer)
      try { entries[i].cb(false, null, reason) } catch (_e) {}
    }
  }

  private startHeartbeat() {
    if (this.heartbeatTimer != null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.disposed || !this.connected) return
      const t0 = Date.now()
      this.rpc('hello', {}, (ok) => {
        if (ok && this.connected) {
          this.host.latencyMs = Math.max(1, Date.now() - t0)
        }
      })
    }, HEARTBEAT_INTERVAL_MS)
  }

  private scheduleReconnect(err: string) {
    if (this.disposed || !this.allowAutoReconnect) return
    if (this.reconnectTimer != null) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts))
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 6)
    this.setStatus('reconnecting', err)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.connected) return
      this.connect('')
    }, delay)
  }

  disconnect(intentional: boolean = true) {
    if (intentional) this.disposed = true
    this.clearTimers()
    this.connected = false
    for (let i = 0; i < this.activeRaceTasks.length; i++) {
      try { this.activeRaceTasks[i].close({ code: 1000, reason: 'Disconnect' }) } catch (_e) {}
    }
    this.activeRaceTasks = []
    if (this.socket != null) {
      const sock = this.socket
      this.socket = null
      try { sock.close({ code: 1000, reason: 'Disconnect' }) } catch (_e) {}
    }
    this.rejectAllPending(intentional ? '已主动断开连接' : '连接已中断')
    this.setStatus('offline', intentional ? '' : (this.host.lastError || '连接已中断'))
  }

  /**
   * 微信小程序合规路由：仅走已备案 WSS 中继 / 公网域名隧道；
   * App 端与 Web 端自动从 candidates 中并发竞速（LAN > Tailscale > Tunnel > 中继，127.0.0.1 作兜底）。
   */
  selectEndpoints(offer?: PairingOffer): { primary: ClassifiedEndpoint[]; lastResort: ClassifiedEndpoint[] } {
    const rawCands = offer != null ? offer.candidates : this.host.candidates
    const seen = new Set<string>()
    const all: ClassifiedEndpoint[] = []
    for (let i = 0; i < rawCands.length; i++) {
      const u = rawCands[i].trim()
      if (u === '' || seen.has(u)) continue
      seen.add(u)
      all.push(classifyEndpoint(u))
    }

    // #ifdef MP-WEIXIN
    const wssOnly = all.filter((c) => {
      const low = c.url.toLowerCase()
      return low.startsWith('wss://') && !low.includes('.ts.net') && !low.includes('.trycloudflare.com')
    })
    if (wssOnly.length > 0) {
      wssOnly.sort((a, b) => a.priority - b.priority)
      return { primary: wssOnly, lastResort: [] }
    }
    if (isWeixinDevelopEnv() && getWeixinLocalDevFallback()) {
      const devPrimary: ClassifiedEndpoint[] = []
      const devLoopback: ClassifiedEndpoint[] = []
      for (let i = 0; i < all.length; i++) {
        const c = all[i]
        const low = c.url.toLowerCase()
        if (!low.startsWith('ws://') && !low.startsWith('wss://')) continue
        if (c.track === 'loopback') devLoopback.push(c)
        else devPrimary.push(c)
      }
      devPrimary.sort((a, b) => a.priority - b.priority)
      if (devPrimary.length > 0 || devLoopback.length > 0) {
        return {
          primary: devPrimary.length > 0 ? devPrimary : devLoopback,
          lastResort: devPrimary.length > 0 ? devLoopback : [],
        }
      }
    }
    return { primary: [classifyEndpoint(DEFAULT_WEIXIN_RELAY)], lastResort: [] }
    // #endif

    // #ifndef MP-WEIXIN
    const primary: ClassifiedEndpoint[] = []
    const lastResort: ClassifiedEndpoint[] = []
    for (let i = 0; i < all.length; i++) {
      if (all[i].track === 'loopback') lastResort.push(all[i])
      else primary.push(all[i])
    }
    if (primary.length === 0 && lastResort.length === 0) {
      primary.push(classifyEndpoint(DEFAULT_WEIXIN_RELAY))
    }
    primary.sort((a, b) => a.priority - b.priority)
    return { primary, lastResort }
    // #endif
  }

  connect(otp: string = '', offer?: PairingOffer, onReady?: (ok: boolean, err: string) => void) {
    if (this.disposed) return
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // 已配对重连允许断线自动退避重试；首次 OTP 配对失败不盲目重试
    this.allowAutoReconnect = otp === ''
    this.setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting', '')
    const plan = this.selectEndpoints(offer)
    const batch = plan.primary.length > 0 ? plan.primary : plan.lastResort
    this.raceBatch(batch, otp, plan.primary.length > 0 ? plan.lastResort : [], onReady)
  }

  private raceBatch(
    candidates: ClassifiedEndpoint[],
    otp: string,
    fallbackBatch: ClassifiedEndpoint[],
    onReady?: (ok: boolean, err: string) => void,
  ) {
    if (this.disposed) return
    if (candidates.length === 0) {
      this.setStatus('offline', '无可用连接地址')
      if (onReady != null) onReady(false, '无可用连接地址')
      return
    }

    const identity = ensureClientIdentity()
    const t0 = Date.now()
    let settled = false
    let failedCount = 0
    let fatalAuthErr = ''
    const activeTasks: SocketTask[] = []
    this.activeRaceTasks = activeTasks

    const abortAllExcept = (winner: SocketTask | null) => {
      if (this.raceTimer != null) {
        clearTimeout(this.raceTimer)
        this.raceTimer = null
      }
      for (let i = 0; i < activeTasks.length; i++) {
        if (activeTasks[i] !== winner) {
          try { activeTasks[i].close({ code: 1000, reason: 'Candidate settled' }) } catch (_e) {}
        }
      }
      this.activeRaceTasks = winner != null ? [winner] : []
    }

    const finalizeFail = (errText: string, isAuthFatal: boolean) => {
      if (settled || this.disposed) return
      settled = true
      abortAllExcept(null)
      if (!isAuthFatal && fallbackBatch.length > 0) {
        this.raceBatch(fallbackBatch, otp, [], onReady)
        return
      }
      const finalMsg = errText !== '' ? errText : '主机不可达'
      this.connected = false
      this.setStatus('offline', finalMsg)
      if (isAuthFatal) this.allowAutoReconnect = false
      if (onReady != null) onReady(false, finalMsg)
      else if (!isAuthFatal) this.scheduleReconnect(finalMsg)
    }

    const handleFailure = (errText: string, isAuthFatal: boolean) => {
      if (settled || this.disposed) return
      failedCount += 1
      if (isAuthFatal && fatalAuthErr === '') fatalAuthErr = errText
      if (isAuthFatal) {
        finalizeFail(fatalAuthErr, true)
        return
      }
      if (failedCount >= candidates.length) {
        finalizeFail(errText !== '' ? errText : '所有连接路径均失败', false)
      }
    }

    const timeoutMs = fallbackBatch.length > 0 ? CANDIDATE_TIMEOUT_MS : FALLBACK_TIMEOUT_MS
    const trackNames = Array.from(new Set(candidates.map((c) => c.trackLabel))).join(' / ')
    this.raceTimer = setTimeout(() => {
      if (!settled && !this.disposed) {
        finalizeFail(`连接超时（已尝试：${trackNames || '全部通道'}，请检查电脑端穿透状态或一键自愈）`, false)
      }
    }, timeoutMs)

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      const clientEphPub = i === 0 ? identity.ephPubB64 : createEphemeralKey()
      let candSpliceId = ''
      let candSessionId = ''
      let candHandshaked = false

      const task = uni.connectSocket({
        url: cand.url,
        success: () => {},
        fail: (err) => handleFailure(err?.errMsg ?? '连接失败', false),
      })
      activeTasks.push(task)

      task.onOpen(() => {
        if (settled || this.disposed) {
          try { task.close({ code: 1000, reason: 'Already settled' }) } catch (_e) {}
          return
        }
        if (cand.isRelay) {
          task.send({
            data: JSON.stringify({
              type: 'client.connect',
              hostId: this.host.hostId,
              clientId: identity.deviceId,
            }),
          })
        } else {
          this.sendClientHello(task, identity, clientEphPub, otp, false, '')
        }
      })

      task.onError(() => {
        if (!settled && !candHandshaked) {
          handleFailure('通道连接错误', false)
        }
      })

      task.onMessage((res) => {
        if (this.disposed) return
        const raw = typeof res.data === 'string' ? res.data : ''
        if (raw === '') return

        if (settled && this.socket === task && candHandshaked) {
          let payloadStr = raw
          if (cand.isRelay) {
            const env = safeParseJson(raw)
            if (env == null) return
            const t = getStr(env, 'type') ?? ''
            if (t === 'splice.closed') {
              this.connected = false
              this.socket = null
              if (this.heartbeatTimer != null) {
                clearInterval(this.heartbeatTimer)
                this.heartbeatTimer = null
              }
              this.rejectAllPending('中继通道已关闭')
              this.scheduleReconnect('中继通道已关闭')
              return
            }
            if (t !== 'splice.frame') return
            payloadStr = getStr(env, 'data') ?? ''
          }
          const plain = openFrame(candSessionId, payloadStr)
          if (plain == null) return
          const msg = safeParseJson(plain)
          if (msg == null) return
          const mType = getStr(msg, 'type') ?? ''
          if (mType === 'rpc.res') {
            const id = getNum(msg, 'id') ?? 0
            const ent = this.pending.get(id)
            if (ent != null) {
              this.pending.delete(id)
              clearTimeout(ent.timer)
              const ok = getBool(msg, 'ok') ?? false
              ent.cb(ok, getObj(msg, 'result'), getStr(msg, 'error') ?? '')
            }
          } else if (mType === 'event' && this.onEvent != null) {
            const evName = getStr(msg, 'event') ?? ''
            const evData = getObj(msg, 'data') ?? {}
            this.host.lastSeq = getNum(msg, 'seq') ?? this.host.lastSeq
            this.onEvent(evName, evData)
          }
          return
        }

        if (settled) return

        const ctrl = safeParseJson(raw)
        if (ctrl == null) return
        const ctrlType = getStr(ctrl, 'type') ?? ''
        if (ctrlType === 'client.connected') {
          candSpliceId = getStr(ctrl, 'spliceId') ?? ''
          const pinnedKey = getStr(ctrl, 'hostPubKey') ?? ''
          if (pinnedKey !== '' && pinnedKey !== this.host.pubKey) {
            try { task.close({ code: 4002, reason: 'Host key pin mismatch' }) } catch (_e) {}
            handleFailure('主机公钥指纹异常变更，已阻断连接', true)
            return
          }
          this.sendClientHello(task, identity, clientEphPub, otp, true, candSpliceId)
          return
        }

        let helloObj: JsonObject | null = ctrl
        if (cand.isRelay && ctrlType === 'splice.frame') {
          helloObj = safeParseJson(getStr(ctrl, 'data') ?? '')
        }
        if (helloObj == null) return
        const hType = getStr(helloObj, 'type') ?? ''
        if (hType === 'host.error') {
          const code = getStr(helloObj, 'code') ?? ''
          const isAuth =
            code === 'OTP_INVALID' ||
            code === 'OTP_USED' ||
            code === 'OTP_EXPIRED' ||
            code === 'KEY_PIN_MISMATCH' ||
            code === 'DEVICE_REVOKED'
          try { task.close({ code: 4001, reason: code }) } catch (_e) {}
          handleFailure(getStr(helloObj, 'error') ?? '握手失败', isAuth)
          return
        }
        if (hType === 'host.hello') {
          const hostEph = getStr(helloObj, 'hostEphemeralPubB64') ?? ''
          try {
            candSessionId = deriveChannelFromHandshake(this.host.hostId, this.host.pubKey, hostEph, clientEphPub)
          } catch (_e) {
            handleFailure('密钥协商失败', true)
            return
          }
          candHandshaked = true
          settled = true
          this.reconnectAttempts = 0
          this.allowAutoReconnect = true
          this.socket = task
          this.spliceId = candSpliceId
          this.sessionId = candSessionId
          this.connected = true
          this.host.latencyMs = Math.max(1, Date.now() - t0)
          this.host.activeTrack = cand.trackLabel
          this.host.bootId = getStr(helloObj, 'bootId') ?? ''
          this.setStatus('online', '')
          abortAllExcept(task)
          this.startHeartbeat()
          if (onReady != null) onReady(true, '')
        }
      })

      task.onClose(() => {
        if (this.socket === task) {
          this.socket = null
          this.connected = false
          if (this.heartbeatTimer != null) {
            clearInterval(this.heartbeatTimer)
            this.heartbeatTimer = null
          }
          this.rejectAllPending('连接已断开')
          if (!this.disposed) this.scheduleReconnect('连接已断开')
        } else if (!settled && !candHandshaked) {
          handleFailure('连接已关闭', false)
        }
      })
    }
  }

  private sendClientHello(
    task: SocketTask,
    identity: { deviceId: string; staticPubB64: string; ephPubB64: string },
    clientEphPub: string,
    otp: string,
    viaRelay: boolean,
    spliceId: string,
  ) {
    const hello = JSON.stringify({
      type: 'client.hello',
      deviceId: identity.deviceId,
      name: 'Magpie-Hub-Client',
      platform: 'uniappx',
      capabilities: ['e2ee.x25519-chacha20.v1'],
      clientStaticPubB64: identity.staticPubB64,
      clientEphemeralPubB64: clientEphPub,
      otp,
    })
    if (viaRelay) {
      task.send({ data: JSON.stringify({ type: 'splice.frame', spliceId, data: hello }) })
    } else {
      task.send({ data: hello })
    }
  }

  rpc(method: string, params: JsonObject, cb: RpcCallback) {
    if (!this.connected || this.socket == null) {
      cb(false, null, '主机离线')
      return
    }
    const id = ++this.rpcSeq
    const timer = setTimeout(() => {
      const ent = this.pending.get(id)
      if (ent != null) {
        this.pending.delete(id)
        ent.cb(false, null, '请求超时')
      }
    }, RPC_TIMEOUT_MS)
    this.pending.set(id, { cb, timer })

    try {
      const plain = JSON.stringify({ type: 'rpc.req', id, method, params })
      const sealed = sealFrame(this.sessionId, plain)
      if (this.spliceId !== '') {
        this.socket.send({ data: JSON.stringify({ type: 'splice.frame', spliceId: this.spliceId, data: sealed }) })
      } else {
        this.socket.send({ data: sealed })
      }
    } catch (err: unknown) {
      const ent = this.pending.get(id)
      if (ent != null) {
        this.pending.delete(id)
        clearTimeout(ent.timer)
        ent.cb(false, null, String((err as Error)?.message ?? err))
      }
    }
  }
}

export const connections = new Map<string, HostConnection>()

export function disconnectHost(hostId: string) {
  const prev = connections.get(hostId)
  if (prev != null) {
    connections.delete(hostId)
    prev.disconnect(true)
  }
}

export function connectHost(
  host: HostNode,
  otp: string,
  offer: PairingOffer | null,
  onEvent: EventListener,
  onReady: (ok: boolean, err: string) => void,
  onStatusChange?: (status: ConnectionStatus, err: string) => void,
) {
  const prev = connections.get(host.hostId)
  if (prev != null) {
    prev.disconnect(true)
  }
  const conn = new HostConnection(host, onEvent, onStatusChange)
  connections.set(host.hostId, conn)
  conn.connect(otp, offer ?? undefined, onReady)
}
