import { getBool, getNum, getObj, getStr } from './hub-protocol'
import type { HostNode, JsonObject, PairingOffer } from './hub-protocol'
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
  pending: Map<number, RpcCallback> = new Map()
  onEvent: EventListener | null = null

  constructor(host: HostNode, onEvent: EventListener | null) {
    this.host = host
    this.onEvent = onEvent
  }

  /**
   * 微信小程序合规路由：仅走已备案 WSS 中继 / 公网域名隧道；
   * App 端（Android/iOS/HarmonyOS）与 Web 端自动从 candidates 中并发竞速（LAN > Tailscale > Tunnel > 中继，127.0.0.1 作兜底）。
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
    // 显式本地调试回退：严格限定 envVersion === 'develop' 且用户主动开启开关，
    // 配合微信开发者工具勾选「不校验合法域名」直连本机/局域网 magpie-hubd；生产/体验版永远严守 wss:// 合规。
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
    if (candidates.length === 0) {
      if (onReady != null) onReady(false, '无可用连接候选地址')
      return
    }

    const identity = ensureClientIdentity()
    const t0 = Date.now()
    let settled = false
    let failedCount = 0
    let fatalAuthErr = ''
    const activeTasks: SocketTask[] = []

    const abortAllExcept = (winner: SocketTask) => {
      for (let i = 0; i < activeTasks.length; i++) {
        if (activeTasks[i] !== winner) {
          try { activeTasks[i].close({ code: 1000, reason: 'Candidate lost race' }) } catch (_e) {}
        }
      }
    }

    const handleFailure = (errText: string, isAuthFatal: boolean) => {
      if (settled) return
      failedCount += 1
      if (isAuthFatal && fatalAuthErr === '') fatalAuthErr = errText
      if (failedCount >= candidates.length) {
        if (fatalAuthErr !== '') {
          settled = true
          if (onReady != null) onReady(false, fatalAuthErr)
          return
        }
        if (fallbackBatch.length > 0) {
          this.raceBatch(fallbackBatch, otp, [], onReady)
          return
        }
        settled = true
        if (onReady != null) onReady(false, errText !== '' ? errText : '所有连接路径均失败')
      }
    }

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      const clientEphPub = i === 0 ? identity.ephPubB64 : createEphemeralKey()
      let candSpliceId = ''
      let candSessionId = ''
      let candHandshaked = false

      const task = uni.connectSocket({
        url: cand.url,
        success: () => {},
        fail: (err) => handleFailure(err.errMsg, false),
      })
      activeTasks.push(task)

      task.onOpen(() => {
        if (settled) {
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

      task.onMessage((res) => {
        const raw = typeof res.data === 'string' ? res.data : ''
        if (raw === '') return

        // 获胜连接进入稳定 E2EE 业务帧接收
        if (settled && this.socket === task && candHandshaked) {
          let payloadStr = raw
          if (cand.isRelay) {
            const env = JSON.parse(raw) as JsonObject
            const t = getStr(env, 'type') ?? ''
            if (t === 'splice.closed') {
              this.connected = false
              this.host.online = false
              return
            }
            if (t !== 'splice.frame') return
            payloadStr = getStr(env, 'data') ?? ''
          }
          const plain = openFrame(candSessionId, payloadStr)
          if (plain == null) return
          const msg = JSON.parse(plain) as JsonObject
          const mType = getStr(msg, 'type') ?? ''
          if (mType === 'rpc.res') {
            const id = getNum(msg, 'id') ?? 0
            const cb = this.pending.get(id)
            if (cb != null) {
              this.pending.delete(id)
              const ok = getBool(msg, 'ok') ?? false
              cb(ok, getObj(msg, 'result'), getStr(msg, 'error') ?? '')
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

        const ctrl = JSON.parse(raw) as JsonObject
        const ctrlType = getStr(ctrl, 'type') ?? ''
        if (ctrlType === 'client.connected') {
          candSpliceId = getStr(ctrl, 'spliceId') ?? ''
          const pinnedKey = getStr(ctrl, 'hostPubKey') ?? ''
          if (pinnedKey !== '' && pinnedKey !== this.host.pubKey) {
            task.close({ code: 4002, reason: 'Host key pin mismatch' })
            handleFailure('主机公钥指纹异常变更，已阻断连接', true)
            return
          }
          this.sendClientHello(task, identity, clientEphPub, otp, true, candSpliceId)
          return
        }

        let helloObj = ctrl
        if (cand.isRelay && ctrlType === 'splice.frame') {
          helloObj = JSON.parse(getStr(ctrl, 'data') ?? '{}') as JsonObject
        }
        const hType = getStr(helloObj, 'type') ?? ''
        if (hType === 'host.error') {
          const code = getStr(helloObj, 'code') ?? ''
          const isAuth = code === 'OTP_INVALID' || code === 'OTP_USED' || code === 'OTP_EXPIRED' || code === 'KEY_PIN_MISMATCH' || code === 'DEVICE_REVOKED'
          task.close({ code: 4001, reason: code })
          handleFailure(getStr(helloObj, 'error') ?? '握手失败', isAuth)
          return
        }
        if (hType === 'host.hello') {
          const hostEph = getStr(helloObj, 'hostEphemeralPubB64') ?? ''
          candSessionId = deriveChannelFromHandshake(this.host.hostId, this.host.pubKey, hostEph, clientEphPub)
          candHandshaked = true
          settled = true
          this.socket = task
          this.spliceId = candSpliceId
          this.sessionId = candSessionId
          this.connected = true
          this.host.online = true
          this.host.latencyMs = Date.now() - t0
          this.host.activeTrack = cand.trackLabel
          this.host.bootId = getStr(helloObj, 'bootId') ?? ''
          abortAllExcept(task)
          if (onReady != null) onReady(true, '')
        }
      })

      task.onClose(() => {
        if (this.socket === task) {
          this.connected = false
          this.host.online = false
        } else if (!settled && !candHandshaked) {
          handleFailure('连接提前关闭', false)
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
      name: 'Magpie-Hub-Mobile',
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
    this.pending.set(id, cb)
    const plain = JSON.stringify({ type: 'rpc.req', id, method, params })
    const sealed = sealFrame(this.sessionId, plain)
    if (this.spliceId !== '') {
      this.socket.send({ data: JSON.stringify({ type: 'splice.frame', spliceId: this.spliceId, data: sealed }) })
    } else {
      this.socket.send({ data: sealed })
    }
  }
}

export const connections = new Map<string, HostConnection>()

export function connectHost(host: HostNode, otp: string, offer: PairingOffer | null, onEvent: EventListener, onReady: (ok: boolean, err: string) => void) {
  const conn = new HostConnection(host, onEvent)
  connections.set(host.hostId, conn)
  conn.connect(otp, offer ?? undefined, onReady)
}
