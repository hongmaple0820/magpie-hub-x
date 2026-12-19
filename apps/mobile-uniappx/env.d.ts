/// <reference types="vite/client" />
/// <reference types="@dcloudio/types" />

declare module '*.uvue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

interface UTSJSONObject {
  [key: string]: any
  getString(key: string): string | null
  getNumber(key: string): number | null
  getBoolean(key: string): boolean | null
  getJSON(key: string): UTSJSONObject | null
  getArray<T = any>(key: string): T[] | null
}

type UniSwitchChangeEvent = {
  detail: {
    value: boolean
  }
}

type SocketTask = UniApp.SocketTask

declare const wx: any
