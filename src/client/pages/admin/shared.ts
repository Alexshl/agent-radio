export interface TtsData {
  providers: { id: string; label: string; configured: boolean; region?: string; model?: string }[]
  voices: {
    key: string
    provider: string
    id: string
    label: string
    lang: string
    enabled: boolean
    providerConfigured: boolean
    isDefault: boolean
    engineOn?: boolean
  }[]
  defaultVoice: string
}
export interface LocalEngine {
  id: string
  label: string
  lang: string
  license: string
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string
  enabled: boolean
  voices: { id: string; key: string; label: string; lang: string; enabled: boolean }[]
}
export interface LocalData {
  configured: boolean
  reachable: boolean
  engines: LocalEngine[]
}
export interface AdminSettings {
  allowOwnUrls: boolean
  messageLimitPerHour: number
  maxAudioMb: number
  maxAudioMinutes: number
  allowUserUploads: boolean
  uploadQuotaMb: number
  defaultMusicGainDb: number
  defaultVoiceGainDb: number
  defaultSpeechRate: number
}
