/// <reference types="vite/client" />
/// <reference types="@dcloudio/types" />

declare module '*.uvue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

declare module '@/uni_modules/magpie-crypto-uts' {
  export type ClientIdentity = {
    deviceId: string
    staticPubB64: string
    ephPubB64: string
  }
  export type MagpieClientIdentity = ClientIdentity
  export function ensureClientIdentity(): ClientIdentity
  export function createEphemeralKey(): string
  export function deriveChannelFromHandshake(
    hostId: string,
    hostStaticPub: string,
    hostEphPub: string,
    clientEphPub?: string,
  ): string
  export function sealFrame(sessionId: string, plaintext: string): string
  export function openFrame(sessionId: string, wireText: string): string | null
  export function requestBiometricConfirm(reason: string, cb: (verified: boolean) => void): void
}

declare module '@/uni_modules/magpie-island-uts' {
  import type { IslandOemProfile, IslandState } from './utils/hub-protocol'
  export function updateDynamicIsland(state: IslandState): void
  export function stopDynamicIsland(): void
  export function getIslandOemProfile(): IslandOemProfile
}

declare module '@/uni_modules/magpie-pet-uts' {
  import type { PetMood } from './utils/hub-protocol'
  export function triggerPetHaptic(kind: 'light' | 'medium' | 'heavy'): void
  export function startFloatingPet(skin: string, mood: PetMood): void
  export function syncFloatingPet(skin: string, mood: PetMood, badgeCount: number, statusText: string): void
  export function stopFloatingPet(): void
}

declare module '@/uni_modules/magpie-push-uts' {
  import type { InboxItem } from './utils/hub-protocol'
  export function startKeepaliveService(): void
  export function postApprovalNotification(item: InboxItem): void
}

declare module '@/uni_modules/magpie-voice-uts' {
  export type VoiceCaptureCallbacks = {
    onPcmFrame?: (base64Pcm16: string, db: number) => void
    onFinalText?: (text: string) => void
    onError?: (err: string) => void
  }
  export function speakableText(raw: string): string
  export function startVoiceCapture(mode: 'ptt' | 'call', cbs: VoiceCaptureCallbacks): void
  export function stopVoiceCapture(): void
  export function speakText(text: string): void
}

declare module '@/uni_modules/magpie-wearable-uts' {
  export function pushWristDigest(packetJson: string): void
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
