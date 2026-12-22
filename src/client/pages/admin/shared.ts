import { useMutation, useQueryClient } from '@tanstack/react-query'
import { put } from '../../api/client'
import { usePlayer } from '../../components/Player'
import { useToast } from '../../components/Toast'
import { useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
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

// Saves the global settings (PUT /admin/settings) and refetches them.
export function useSaveAdminSettings() {
  const qc = useQueryClient()
  const fail = useErrorToast()
  return useMutation({
    mutationFn: (b: Partial<AdminSettings>) => put('/admin/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-settings'] }),
    onError: fail,
  })
}

export interface TtsTestResult {
  ok: boolean
  ms?: number
  error?: string
  audio?: string
  mime?: string
}

// Shows the result of a voice test: a toast and, when the server sent a sample, plays it in the global player.
// `announceOk`: also toast the time of the test (the Piper list shows only failures).
export function useTtsTestResult() {
  const toast = useToast()
  const player = usePlayer()
  return (r: TtsTestResult, o: { key: string; title: string; announceOk?: boolean }) => {
    if (!r.ok) return toast(`${S.admin.tts.testFail}: ${r.error ?? ''}`, 'danger')
    if (o.announceOk) toast(S.admin.tts.testOk(r.ms ?? 0))
    if (r.audio) player.start({ key: o.key, kind: 'voice', src: `data:${r.mime};base64,${r.audio}`, title: o.title })
  }
}
