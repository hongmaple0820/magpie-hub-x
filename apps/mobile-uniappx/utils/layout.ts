// 跨端状态栏、刘海安全区与微信小程序胶囊避让计算（杜绝硬编码 padding-top: 44px）
import { ref } from 'vue'

export const safeTopPx = ref(24)
export const safeBottomPx = ref(0)
export const capsuleRightPx = ref(0)

export function refreshSafeArea(): void {
  try {
    let statusBar = 0
    let bottomInset = 0
    let winWidth = 375

    // #ifdef MP-WEIXIN || APP || H5
    try {
      const info = typeof (uni as any).getWindowInfo === 'function'
        ? (uni as any).getWindowInfo()
        : uni.getSystemInfoSync()
      statusBar = Number(info?.statusBarHeight ?? 0)
      winWidth = Number(info?.windowWidth ?? 375)
      bottomInset = Number(info?.safeAreaInsets?.bottom ?? 0)
    } catch (_e) {
      statusBar = 24
    }
    // #endif

    let topPad = statusBar > 0 ? statusBar + 8 : 14
    let rightClear = 0

    // 微信小程序右上角胶囊按钮避让
    // #ifdef MP-WEIXIN
    try {
      if (typeof (uni as any).getMenuButtonBoundingClientRect === 'function') {
        const rect = (uni as any).getMenuButtonBoundingClientRect()
        if (rect != null && Number(rect.top) > 0) {
          topPad = Math.max(topPad, Number(rect.top))
          const gap = winWidth - Number(rect.left)
          if (gap > 0 && gap < winWidth * 0.5) {
            rightClear = Math.ceil(gap + 8)
          }
        }
      }
    } catch (_e) {}
    // #endif

    safeTopPx.value = Math.max(12, Math.round(topPad))
    safeBottomPx.value = Math.max(0, Math.round(bottomInset))
    capsuleRightPx.value = Math.max(0, Math.round(rightClear))
  } catch (_e) {
    safeTopPx.value = 24
  }
}

refreshSafeArea()
