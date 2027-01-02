// 鹊枢 X 跨端形态能力边界单一事实源（pro-form-parity Capability-First SSOT）。
// 所有端侧分支均基于编译期条件与特性检测收敛于本模块，禁用 UA 与平台字符串嗅探。

export type PlatformId = 'app-android' | 'app-ios' | 'app-harmony' | 'mp-weixin' | 'h5'

export type SupportLevel = 'full' | 'degraded' | 'unsupported'

export type CapabilityKey =
  | 'systemIslandOverlay'
  | 'oemCutoutTuning'
  | 'systemPipPet'
  | 'cameraScanQr'
  | 'directLanWs'
  | 'nativeVoiceCapture'
  | 'realtimeVoice'
  | 'biometricGate'
  | 'remotePcHudControl'
  | 'kestrelControl'

export type CapabilityDescriptor = {
  level: SupportLevel
  reason: string
  fallback: string
}

function detectPlatformId(): PlatformId {
  // #ifdef APP-ANDROID
  return 'app-android'
  // #endif
  // #ifdef APP-IOS
  return 'app-ios'
  // #endif
  // #ifdef APP-HARMONY
  return 'app-harmony'
  // #endif
  // #ifdef MP-WEIXIN
  return 'mp-weixin'
  // #endif
  return 'h5'
}

export const PLATFORM_ID: PlatformId = detectPlatformId()

const PLATFORM_LABELS: Record<PlatformId, string> = {
  'app-android': 'Android App',
  'app-ios': 'iOS App',
  'app-harmony': 'HarmonyOS App',
  'mp-weixin': '微信小程序',
  h5: 'Web H5',
}

export const PLATFORM_LABEL: string = PLATFORM_LABELS[PLATFORM_ID]

const FULL_DEFAULT: CapabilityDescriptor = {
  level: 'full',
  reason: '',
  fallback: '',
}

const MATRIX: Record<PlatformId, Record<CapabilityKey, CapabilityDescriptor>> = {
  'app-android': {
    systemIslandOverlay: FULL_DEFAULT,
    oemCutoutTuning: FULL_DEFAULT,
    systemPipPet: FULL_DEFAULT,
    cameraScanQr: FULL_DEFAULT,
    directLanWs: FULL_DEFAULT,
    nativeVoiceCapture: FULL_DEFAULT,
    realtimeVoice: FULL_DEFAULT,
    biometricGate: FULL_DEFAULT,
    remotePcHudControl: FULL_DEFAULT,
    kestrelControl: FULL_DEFAULT,
  },
  'app-ios': {
    systemIslandOverlay: {
      level: 'unsupported',
      reason: 'iOS 禁止第三方全局悬浮窗覆盖其它应用。',
      fallback: '使用应用内顶部灵动岛，或改用 Android / PC 端体验全局悬浮窗。',
    },
    oemCutoutTuning: {
      level: 'unsupported',
      reason: '仅针对 Android 厂商挖孔形态提供样式微调。',
      fallback: '自动使用标准安全区布局。',
    },
    systemPipPet: {
      level: 'degraded',
      reason: 'iOS 仅支持应用内悬浮小鹊。',
      fallback: '在 App 内保持实时动画与对话交互。',
    },
    cameraScanQr: FULL_DEFAULT,
    directLanWs: FULL_DEFAULT,
    nativeVoiceCapture: FULL_DEFAULT,
    realtimeVoice: FULL_DEFAULT,
    biometricGate: FULL_DEFAULT,
    remotePcHudControl: FULL_DEFAULT,
    kestrelControl: FULL_DEFAULT,
  },
  'app-harmony': {
    systemIslandOverlay: {
      level: 'degraded',
      reason: 'HarmonyOS 优先走实况窗与安全区胶囊展示。',
      fallback: '使用应用内顶部灵动岛与系统实况窗样式。',
    },
    oemCutoutTuning: FULL_DEFAULT,
    systemPipPet: {
      level: 'degraded',
      reason: 'HarmonyOS 当前默认应用内悬浮小鹊。',
      fallback: '在 App 内保持实时交互，桌面端支持完整物理桌宠。',
    },
    cameraScanQr: FULL_DEFAULT,
    directLanWs: FULL_DEFAULT,
    nativeVoiceCapture: FULL_DEFAULT,
    realtimeVoice: FULL_DEFAULT,
    biometricGate: FULL_DEFAULT,
    remotePcHudControl: FULL_DEFAULT,
    kestrelControl: FULL_DEFAULT,
  },
  'mp-weixin': {
    systemIslandOverlay: {
      level: 'unsupported',
      reason: '微信小程序沙箱禁止创建系统级全局悬浮窗。',
      fallback: '已自动降级为小程序内顶部迷你岛；如需跨应用悬浮窗请使用 App 或 PC 端。',
    },
    oemCutoutTuning: {
      level: 'unsupported',
      reason: '小程序自动避让微信右上角胶囊，不支持厂商挖孔悬浮调节。',
      fallback: '已自动适配微信安全区。',
    },
    systemPipPet: {
      level: 'degraded',
      reason: '小程序仅支持当前页面内的轻量化小鹊徽章。',
      fallback: '保留对话与待批提醒，桌面物理桌宠请使用 PC 端或 Android App。',
    },
    cameraScanQr: FULL_DEFAULT,
    directLanWs: {
      level: 'degraded',
      reason: '微信小程序正式版强制要求 WSS 加密中继。',
      fallback: '已默认走 WSS 加密中继；仅开发版可手动开启局域网直连调试开关。',
    },
    nativeVoiceCapture: {
      level: 'degraded',
      reason: '小程序受限于微信录音权限与时长上限。',
      fallback: '建议使用底部快捷文本指令，或切换至 App / PC 端体验全双工语音。',
    },
    realtimeVoice: {
      level: 'unsupported',
      reason: '微信小程序暂不支持原生实时双工音频流。',
      fallback: '已为你回退到极速指令或级联对话模式。',
    },
    biometricGate: {
      level: 'degraded',
      reason: '部分微信宿主不提供统一生物识别门禁。',
      fallback: '高危审批改用非阻塞二次确认弹窗核验。',
    },
    remotePcHudControl: FULL_DEFAULT,
    kestrelControl: FULL_DEFAULT,
  },
  h5: {
    systemIslandOverlay: {
      level: 'unsupported',
      reason: '浏览器沙箱不支持系统级全局悬浮窗。',
      fallback: '使用页面顶部迷你岛；如需跨应用悬浮窗请安装 App 或使用 PC 端。',
    },
    oemCutoutTuning: {
      level: 'unsupported',
      reason: 'Web H5 无厂商挖孔悬浮层能力。',
      fallback: '自动使用响应式视口布局。',
    },
    systemPipPet: {
      level: 'degraded',
      reason: 'Web H5 仅支持页面内悬浮小鹊。',
      fallback: '桌面物理桌宠请使用 PC 端 Kestrel / magpie-hud。',
    },
    cameraScanQr: {
      level: 'unsupported',
      reason: '浏览器端未启用原生扫码组件。',
      fallback: '请复制电脑端配对链接并在此粘贴绑定。',
    },
    directLanWs: {
      level: 'degraded',
      reason: 'HTTPS 页面下浏览器拦截明文 ws:// 局域网直连。',
      fallback: '默认通过 wss:// 加密中继连接主机。',
    },
    nativeVoiceCapture: {
      level: 'degraded',
      reason: 'H5 语音采集依赖浏览器 HTTPS 与麦克风授权。',
      fallback: '不可用时可直接使用文本指令发送。',
    },
    realtimeVoice: {
      level: 'degraded',
      reason: 'H5 受限于浏览器音频管线，延迟高于原生 App。',
      fallback: '建议使用级联对话或切换 PC / App 端。',
    },
    biometricGate: {
      level: 'degraded',
      reason: 'Web H5 未统一接入系统生物识别。',
      fallback: '高危审批使用二次确认核验。',
    },
    remotePcHudControl: FULL_DEFAULT,
    kestrelControl: FULL_DEFAULT,
  },
}

export function getCapability(key: CapabilityKey): CapabilityDescriptor {
  return MATRIX[PLATFORM_ID][key]
}

export function isSupported(key: CapabilityKey): boolean {
  return MATRIX[PLATFORM_ID][key].level !== 'unsupported'
}

export function isDegraded(key: CapabilityKey): boolean {
  return MATRIX[PLATFORM_ID][key].level === 'degraded'
}

export function capabilityNote(key: CapabilityKey): string {
  const cap = MATRIX[PLATFORM_ID][key]
  if (cap.level === 'full') return ''
  if (cap.fallback !== '') return `${cap.reason}${cap.fallback}`
  return cap.reason
}

export function platformBoundarySummary(): string {
  if (PLATFORM_ID === 'mp-weixin') {
    return '微信小程序专注于远程 WSS 监控、多 Agent 审批与会话指令；系统悬浮窗、本地推理与全双工语音请使用 PC 端或 Android App。'
  }
  if (PLATFORM_ID === 'h5') {
    return 'Web H5 专注于跨设备链接配对、远程监控与审批；原生扫码、系统悬浮窗与本地算力请使用 PC 端或 App。'
  }
  if (PLATFORM_ID === 'app-ios') {
    return 'iOS App 提供 E2EE 远程控制、扫码与实时语音；全局跨应用悬浮窗与本地大模型请使用 PC 端或 Android 旗舰版。'
  }
  if (PLATFORM_ID === 'app-harmony') {
    return 'HarmonyOS App 提供 E2EE 远程控制、多主机切换与实况窗适配；本地大模型与桌面 CUA 请使用 PC 端。'
  }
  return 'Android App 支持 E2EE 远程控制、挖孔悬浮灵动岛、桌宠与生物识别审批；本地大模型网关与桌面 CUA 请在 PC 端操作。'
}

const DISALLOWED_ROUTES: Record<PlatformId, string[]> = {
  'app-android': [],
  'app-ios': [],
  'app-harmony': [],
  'mp-weixin': [],
  h5: [],
}

/**
 * 安全收敛无权或当前形态不支持的深链路由，防止白屏或报错。
 */
export function resolveAllowedRoute(url: string): { url: string; redirected: boolean } {
  const blocked = DISALLOWED_ROUTES[PLATFORM_ID]
  for (let i = 0; i < blocked.length; i++) {
    if (url.indexOf(blocked[i]) === 0) {
      return { url: '/pages/cockpit/index', redirected: true }
    }
  }
  return { url, redirected: false }
}
