import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { del, get, post, put } from '../../api/client'
import { usePlayer } from '../../components/Player'
import { useToast } from '../../components/Toast'
import { ErrorBox, Loading, Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { limitOptions } from '../../lib/message-limit'
import { fmtRate } from '../../lib/format'
import { DefaultLevel, LocalCard, PiperCard } from './TtsLocal'
import type { AdminSettings, TtsData } from './shared'

const PROVIDER_DESC: Record<string, string> = {
  azure: S.admin.tts.descAzure,
  piper: S.admin.tts.descPiper,
  openai: S.admin.tts.descOpenai,
  gemini: S.admin.tts.descGemini,
}
const LANG_TAG: Record<string, string> = {
  uk: 'uk-UA',
  ru: 'ru-RU',
  en: 'en',
  lv: 'lv-LV',
  et: 'et-EE',
  lt: 'lt-LT',
  de: 'de-DE',
  sv: 'sv-SE',
  multi: '',
}

function ProviderRow({ p, voices }: { p: TtsData['providers'][number]; voices: TtsData['voices'] }) {
  const qc = useQueryClient()
  const player = usePlayer()
  const toast = useToast()
  const fail = useErrorToast()
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState('')
  const [region, setRegion] = useState(p.region ?? '')
  const [model, setModel] = useState(p.model ?? '')
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-tts'] })
  const saveM = useMutation({
    mutationFn: () =>
      put(`/admin/tts/providers/${p.id}`, { key: key || undefined, region: region || undefined, model: model || undefined }),
    onSuccess: () => {
      setKey('')
      setOpen(false)
      refresh()
    },
    onError: fail,
  })
  const removeM = useMutation({ mutationFn: () => del(`/admin/tts/providers/${p.id}`), onSuccess: refresh, onError: fail })
  const testM = useMutation({
    mutationFn: () =>
      post<{ ok: boolean; ms?: number; error?: string; audio?: string; mime?: string }>(`/admin/tts/providers/${p.id}/test`, {
        voice: voices.find((v) => v.provider === p.id)?.key,
      }),
    onSuccess: (r) => {
      if (!r.ok) return toast(`${S.admin.tts.testFail}: ${r.error ?? ''}`, 'danger')
      toast(S.admin.tts.testOk(r.ms ?? 0))
      if (r.audio)
        player.start({
          key: `tts-test:${p.id}`,
          kind: 'voice',
          src: `data:${r.mime};base64,${r.audio}`,
          title: S.admin.tts.testSample(p.label),
        })
    },
    onError: fail,
  })
  const isPiper = p.id === 'piper'
  return (
    <div style={{ borderBottom: '1px solid var(--border)' }}>
      <div className="ar-prov" style={{ borderBottom: 0 }}>
        <div className="grow" style={{ flex: 1 }}>
          <div className="row" style={{ gap: 8 }}>
            <span style={{ fontWeight: 600 }}>{p.label}</span>
            {isPiper ? (
              <span className="bdg t-success">{S.admin.tts.local}</span>
            ) : p.configured ? (
              <span className="bdg t-success">{S.admin.tts.connected}</span>
            ) : (
              <span className="bdg">{S.admin.tts.notConfigured}</span>
            )}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            {p.id === 'azure' && p.region ? `${S.admin.tts.region} ${p.region} · ` : ''}
            {PROVIDER_DESC[p.id]}
          </div>
        </div>
        {p.configured && (
          <button type="button" className="btn sm" disabled={testM.isPending} onClick={() => testM.mutate()}>
            {testM.isPending ? S.admin.tts.testing : S.admin.tts.test}
          </button>
        )}
        {!isPiper && (
          <button type="button" className="btn sm" onClick={() => setOpen(!open)}>
            {p.configured ? S.admin.tts.edit : S.admin.tts.connect}
          </button>
        )}
      </div>
      {open && (
        <form
          className="stack"
          style={{ gap: 10, padding: '0 16px 14px' }}
          onSubmit={(e) => {
            e.preventDefault()
            saveM.mutate()
          }}
        >
          <div className="field">
            <label htmlFor={`k-${p.id}`}>{S.admin.tts.apiKey}</label>
            <input
              id={`k-${p.id}`}
              className="inp mono"
              type="password"
              autoComplete="off"
              required={!p.configured}
              placeholder={p.configured ? '••••••••' : ''}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <span className="msg muted">{S.admin.tts.keyHint}</span>
          </div>
          {p.id === 'azure' && (
            <div className="field">
              <label htmlFor="az-region">{S.admin.tts.region}</label>
              <input id="az-region" className="inp mono" value={region} onChange={(e) => setRegion(e.target.value)} />
            </div>
          )}
          {(p.id === 'openai' || p.id === 'gemini') && (
            <div className="field">
              <label htmlFor={`m-${p.id}`}>{S.admin.tts.model}</label>
              <input id={`m-${p.id}`} className="inp mono" value={model} onChange={(e) => setModel(e.target.value)} />
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn primary sm" disabled={saveM.isPending}>
              {S.common.save}
            </button>
            {p.configured && (
              <button type="button" className="btn sm danger" onClick={() => removeM.mutate()}>
                {S.admin.tts.removeKey}
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  )
}

const cap1 = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const voiceSource = (v: { provider: string; key: string }) =>
  v.provider === 'local'
    ? cap1(v.key.slice('local:'.length).split('/')[0] ?? 'local')
    : v.provider === 'remote'
      ? `${cap1(v.key.slice('remote:'.length).split('/')[0] ?? 'remote')} (GPU)`
      : cap1(v.provider)

export function TtsTab() {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const q = useQuery({ queryKey: ['admin-tts'], queryFn: () => get<TtsData>('/admin/tts') })
  const st = useQuery({ queryKey: ['admin-settings'], queryFn: () => get<AdminSettings>('/admin/settings') })
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-tts'] })
  const toggle = useMutation({
    mutationFn: (v: { key: string; enabled: boolean }) => put(`/admin/tts/voices/${encodeURIComponent(v.key)}`, { enabled: v.enabled }),
    onSuccess: refresh,
    onError: fail,
  })
  const makeDefault = useMutation({
    mutationFn: (voice: string) => put('/admin/tts/default', { voice }),
    onSuccess: refresh,
    onError: fail,
  })
  const setS = useMutation({
    mutationFn: (b: Partial<AdminSettings>) => put('/admin/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-settings'] }),
    onError: fail,
  })
  if (q.isLoading) return <Loading />
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />
  const limit = st.data?.messageLimitPerHour ?? 60
  return (
    <div className="ar-two">
      <div className="stack" style={{ gap: 16 }}>
        <section className="card" style={{ overflow: 'hidden' }}>
          <div className="card-h" style={{ justifyContent: 'space-between' }}>
            {S.admin.tts.providers}
            <span className="muted" style={{ fontWeight: 400, fontSize: 12.5 }}>
              {S.admin.tts.keysEncrypted}
            </span>
          </div>
          {q.data.providers.map((p) => (
            <ProviderRow key={p.id} p={p} voices={q.data.voices} />
          ))}
        </section>
        <PiperCard />
        <LocalCard />
      </div>
      <div className="stack" style={{ gap: 16 }}>
        <section className="card">
          <div className="card-h">{S.admin.tts.voices}</div>
          <div className="card-b stack" style={{ gap: 12 }}>
            {q.data.voices
              .filter((v) => !v.id.includes('#') && (v.provider !== 'local' || v.engineOn))
              .map((v) => (
                <div className="row between" style={{ gap: 12 }} key={v.key}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 550 }}>
                      {v.label} · {voiceSource(v)}
                      {LANG_TAG[v.lang] ? ` · ${LANG_TAG[v.lang]}` : ''}
                    </div>
                    {v.isDefault ? (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {S.admin.tts.defaultForNew}
                      </div>
                    ) : !v.providerConfigured ? (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {S.admin.tts.providerOff}
                      </div>
                    ) : v.enabled ? (
                      <button
                        type="button"
                        style={{
                          fontSize: 12,
                          background: 'none',
                          border: 0,
                          padding: 0,
                          color: 'var(--brand-primary)',
                          cursor: 'pointer',
                        }}
                        onClick={() => makeDefault.mutate(v.key)}
                      >
                        {S.admin.tts.makeDefault}
                      </button>
                    ) : null}
                  </div>
                  <Switch
                    on={v.enabled && v.providerConfigured}
                    disabled={!v.providerConfigured}
                    onChange={(enabled) => toggle.mutate({ key: v.key, enabled })}
                    label={v.label}
                  />
                </div>
              ))}
            <div className="field">
              {/* biome-ignore lint/a11y/noLabelWithoutControl: caption of the two sliders below */}
              <label>{S.admin.tts.levelsDefaults}</label>
            </div>
            <DefaultLevel
              id="ar-def-music"
              label={S.admin.tts.defaultMusic}
              min={-30}
              max={6}
              value={st.data?.defaultMusicGainDb ?? 0}
              onSave={(defaultMusicGainDb) => setS.mutate({ defaultMusicGainDb })}
            />
            <DefaultLevel
              id="ar-def-voice"
              label={S.admin.tts.defaultVoiceLevel}
              min={-12}
              max={12}
              value={st.data?.defaultVoiceGainDb ?? 0}
              onSave={(defaultVoiceGainDb) => setS.mutate({ defaultVoiceGainDb })}
            />
            <DefaultLevel
              id="ar-def-rate"
              label={S.admin.tts.defaultRate}
              min={0.8}
              max={1.6}
              step={0.05}
              format={fmtRate}
              value={st.data?.defaultSpeechRate ?? 1}
              onSave={(defaultSpeechRate) => setS.mutate({ defaultSpeechRate })}
            />
            <div className="field">
              <label htmlFor="ar-lim">{S.admin.tts.limit}</label>
              <select
                id="ar-lim"
                className="inp"
                value={limit}
                onChange={(e) => setS.mutate({ messageLimitPerHour: Number(e.target.value) })}
              >
                {limitOptions(limit).map((n) => (
                  <option key={n} value={n}>
                    {S.admin.tts.limits[n] ?? S.admin.tts.limitN(n)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>
        <section className="card">
          <div className="card-h">{S.admin.tts.audioLimits}</div>
          <div className="card-b stack" style={{ gap: 12 }}>
            <div className="field">
              <label htmlFor="ar-mb">{S.admin.tts.maxMb}</label>
              <input
                id="ar-mb"
                className="inp"
                type="number"
                min={1}
                max={2000}
                defaultValue={st.data?.maxAudioMb}
                key={st.data?.maxAudioMb}
                onBlur={(e) => e.target.value && setS.mutate({ maxAudioMb: Number(e.target.value) })}
              />
            </div>
            <div className="field">
              <label htmlFor="ar-min">{S.admin.tts.maxMin}</label>
              <input
                id="ar-min"
                className="inp"
                type="number"
                min={1}
                max={240}
                defaultValue={st.data?.maxAudioMinutes}
                key={st.data?.maxAudioMinutes}
                onBlur={(e) => e.target.value && setS.mutate({ maxAudioMinutes: Number(e.target.value) })}
              />
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
