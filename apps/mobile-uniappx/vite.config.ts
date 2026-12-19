import { defineConfig } from 'vite'
import uni from '@dcloudio/vite-plugin-uni'
import { fileURLToPath, URL } from 'node:url'

// 强制启用 uni-app x 编译管线（支持 .uvue / .uts 与 uni_modules UTS 插件）
if (!process.env.UNI_APP_X) {
  process.env.UNI_APP_X = 'true'
}
if (!process.env.UNI_INPUT_DIR) {
  process.env.UNI_INPUT_DIR = fileURLToPath(new URL('.', import.meta.url))
}

export default defineConfig({
  plugins: [uni()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        silenceDeprecations: ['legacy-js-api', 'import'],
      },
    },
  },
})
