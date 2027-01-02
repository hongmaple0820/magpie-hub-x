// 统一 Agent 平台高辨识度色板、短标与 6 态会话/运行状态解析（与桌面端 magpie-hud 100% 视觉同源）
import type { SessionItem } from './hub-protocol'

export type AgentBrandMeta = {
  id: string
  name: string
  short: string
  glyph: string
  color: string
  softBg: string
}

export type SessionStatusVisual = {
  key: string
  label: string
  color: string
  softBg: string
  accent: string
  pulse: boolean
}

const BRAND_MAP: Record<string, AgentBrandMeta> = {
  claude: { id: 'claude', name: 'Claude Code', short: 'Claude', glyph: 'CL', color: '#d97757', softBg: 'rgba(217, 119, 87, 0.16)' },
  anthropic: { id: 'anthropic', name: 'Anthropic', short: 'Claude', glyph: 'CL', color: '#d97757', softBg: 'rgba(217, 119, 87, 0.16)' },
  codex: { id: 'codex', name: 'Codex', short: 'Codex', glyph: 'CX', color: '#10a37f', softBg: 'rgba(16, 163, 127, 0.16)' },
  openai: { id: 'openai', name: 'OpenAI', short: 'OpenAI', glyph: 'OA', color: '#10a37f', softBg: 'rgba(16, 163, 127, 0.16)' },
  dsh: { id: 'dsh', name: 'DeepSeek Harness', short: 'DSH', glyph: 'DS', color: '#4d6bfe', softBg: 'rgba(77, 107, 254, 0.16)' },
  deepseek: { id: 'deepseek', name: 'DeepSeek', short: 'DeepSeek', glyph: 'DS', color: '#4d6bfe', softBg: 'rgba(77, 107, 254, 0.16)' },
  antigravity: { id: 'antigravity', name: 'Antigravity', short: 'AGY', glyph: 'AG', color: '#8b5cf6', softBg: 'rgba(139, 92, 246, 0.16)' },
  agy: { id: 'agy', name: 'Antigravity CLI', short: 'AGY', glyph: 'AG', color: '#8b5cf6', softBg: 'rgba(139, 92, 246, 0.16)' },
  gemini: { id: 'gemini', name: 'Gemini CLI', short: 'Gemini', glyph: 'GM', color: '#4285f4', softBg: 'rgba(66, 133, 244, 0.16)' },
  google: { id: 'google', name: 'Google Gemini', short: 'Gemini', glyph: 'GM', color: '#4285f4', softBg: 'rgba(66, 133, 244, 0.16)' },
  cursor: { id: 'cursor', name: 'Cursor', short: 'Cursor', glyph: 'CR', color: '#38bdf8', softBg: 'rgba(56, 189, 248, 0.16)' },
  copilot: { id: 'copilot', name: 'GitHub Copilot', short: 'Copilot', glyph: 'CP', color: '#22c55e', softBg: 'rgba(34, 197, 94, 0.16)' },
  opencode: { id: 'opencode', name: 'OpenCode', short: 'OpenCode', glyph: 'OC', color: '#f59e0b', softBg: 'rgba(245, 158, 11, 0.16)' },
  mimocode: { id: 'mimocode', name: 'MiMo Code', short: 'MiMo', glyph: 'MM', color: '#ff6900', softBg: 'rgba(255, 105, 0, 0.16)' },
  kilo: { id: 'kilo', name: 'Kilo Code', short: 'Kilo', glyph: 'KL', color: '#eab308', softBg: 'rgba(234, 179, 8, 0.16)' },
  kimi: { id: 'kimi', name: 'Kimi Code', short: 'Kimi', glyph: 'KM', color: '#0ea5e9', softBg: 'rgba(14, 165, 233, 0.16)' },
  qwen: { id: 'qwen', name: 'Qwen Code', short: 'Qwen', glyph: 'QW', color: '#a855f7', softBg: 'rgba(168, 85, 247, 0.16)' },
  glm: { id: 'glm', name: 'GLM Coding', short: 'GLM', glyph: 'GL', color: '#06b6d4', softBg: 'rgba(6, 182, 212, 0.16)' },
  zhipu: { id: 'zhipu', name: '智谱清言', short: '智谱', glyph: 'ZP', color: '#06b6d4', softBg: 'rgba(6, 182, 212, 0.16)' },
  minimax: { id: 'minimax', name: 'MiniMax', short: 'MiniMax', glyph: 'MX', color: '#f43f5e', softBg: 'rgba(244, 63, 94, 0.16)' },
  trae: { id: 'trae', name: 'TRAE', short: 'TRAE', glyph: 'TR', color: '#14b8a6', softBg: 'rgba(20, 184, 166, 0.16)' },
  qoder: { id: 'qoder', name: 'Qoder', short: 'Qoder', glyph: 'QD', color: '#6366f1', softBg: 'rgba(99, 102, 241, 0.16)' },
  windsurf: { id: 'windsurf', name: 'Windsurf', short: 'Windsurf', glyph: 'WS', color: '#06b6d4', softBg: 'rgba(6, 182, 212, 0.16)' },
  cline: { id: 'cline', name: 'Cline', short: 'Cline', glyph: 'CN', color: '#38bdf8', softBg: 'rgba(56, 189, 248, 0.16)' },
  roo: { id: 'roo', name: 'Roo Code', short: 'Roo', glyph: 'RO', color: '#818cf8', softBg: 'rgba(129, 140, 248, 0.16)' },
  zed: { id: 'zed', name: 'Zed', short: 'Zed', glyph: 'ZD', color: '#3b82f6', softBg: 'rgba(59, 130, 246, 0.16)' },
  vscode: { id: 'vscode', name: 'VS Code', short: 'VS Code', glyph: 'VS', color: '#007acc', softBg: 'rgba(0, 122, 204, 0.16)' },
  deveco: { id: 'deveco', name: 'DevEco Code', short: 'DevEco', glyph: 'DE', color: '#0a59f7', softBg: 'rgba(10, 89, 247, 0.16)' },
  workbuddy: { id: 'workbuddy', name: 'WorkBuddy', short: 'WBuddy', glyph: 'WB', color: '#3b82f6', softBg: 'rgba(59, 130, 246, 0.16)' },
  codebuddy: { id: 'codebuddy', name: 'CodeBuddy', short: 'CBuddy', glyph: 'CB', color: '#2563eb', softBg: 'rgba(37, 99, 235, 0.16)' },
  kestrel: { id: 'kestrel', name: 'Kestrel · 隼枢', short: 'Kestrel', glyph: 'KS', color: '#e0532c', softBg: 'rgba(224, 83, 44, 0.16)' },
  lmh: { id: 'kestrel', name: 'Kestrel · 隼枢', short: 'Kestrel', glyph: 'KS', color: '#e0532c', softBg: 'rgba(224, 83, 44, 0.16)' },
}

const FALLBACK_COLORS = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4', '#ec4899', '#6366f1', '#14b8a6']

export function agentBrand(rawId: string): AgentBrandMeta {
  const key = (rawId || 'unknown').toLowerCase().trim()
  if (BRAND_MAP[key] != null) return BRAND_MAP[key]
  const keys = Object.keys(BRAND_MAP)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (k.length >= 3 && key.includes(k)) {
      const base = BRAND_MAP[k]
      return { ...base, id: key }
    }
  }
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  const color = FALLBACK_COLORS[h % FALLBACK_COLORS.length]
  const glyph = key.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || 'AG'
  const short = rawId.trim().slice(0, 8) || 'Agent'
  return { id: key, name: rawId || 'Agent', short, glyph, color, softBg: 'rgba(94, 162, 255, 0.14)' }
}

export function resolveSessionStatus(s: SessionItem): SessionStatusVisual {
  if (s.pending || s.state === 'waiting') {
    return {
      key: 'waiting',
      label: '等你处理',
      color: '#f59e0b',
      softBg: 'rgba(245, 158, 11, 0.18)',
      accent: '#f59e0b',
      pulse: true,
    }
  }
  if (s.state === 'running' || s.phase === 'working') {
    return {
      key: 'running',
      label: s.phase === 'thinking' ? '思考中' : '运行中',
      color: '#22c55e',
      softBg: 'rgba(34, 197, 94, 0.18)',
      accent: '#22c55e',
      pulse: true,
    }
  }
  if (s.phase === 'done' || s.state === 'done') {
    return {
      key: 'done',
      label: '刚完成',
      color: '#38bdf8',
      softBg: 'rgba(56, 189, 248, 0.18)',
      accent: '#38bdf8',
      pulse: false,
    }
  }
  if (s.state === 'online' || s.phase === 'paused') {
    return {
      key: 'online',
      label: s.phase === 'paused' ? '已暂停' : '在线待命',
      color: '#2dd4bf',
      softBg: 'rgba(45, 212, 191, 0.14)',
      accent: '#2dd4bf',
      pulse: false,
    }
  }
  return {
    key: 'idle',
    label: s.state === 'unknown' ? '未知' : '空闲',
    color: '#8b93a5',
    softBg: 'rgba(139, 147, 165, 0.14)',
    accent: 'rgba(255, 255, 255, 0.12)',
    pulse: false,
  }
}

export function sourceKindText(kind: string): string {
  if (kind === 'events') return '事件流'
  if (kind === 'tap') return '实时流'
  if (kind === 'transcript') return '转录真值'
  if (kind === 'registry') return '心跳签到'
  if (kind === 'mtime') return '文件脉冲'
  return '本地'
}
