import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { del, get, post, put } from '../../api/client'
import { usePlayer } from '../../components/Player'
import { useToast } from '../../components/Toast'
import { Loading, Seg, Switch, useErrorToast } from '../../components/ui'
import { LANGS, LANG_NAMES, S } from '../../i18n'
import type { Lang } from '../../i18n'
import { fmtBytes, fmtDb } from '../../lib/format'
import type { LocalData, LocalEngine } from './shared'

export function DefaultLevel(p: {
  id: string
  label: string
  min: number
  max: number
  value: number
  onSave: (v: number) => void
  step?: number
  format?: (v: number) => string
}) {
  const [v, setV] = useState(p.value)
  useEffect(() => setV(p.value), [p.value])
  const commit = () => v !== p.value && p.onSave(v)
  return (
    <div className="field">
      <label htmlFor={p.id}>
        {p.label} <span className="mono">{(p.format ?? fmtDb)(v)}</span>
      </label>
      <input
        id={p.id}
        type="range"
        min={p.min}
        max={p.max}
        step={p.step ?? 1}
        value={v}
        onChange={(e) => setV(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
    </div>
  )
}

function LocalEngineRow({ e }: { e: LocalEngine }) {
  const qc = useQueryClient()
  const player = usePlayer()
  const toast = useToast()
  const fail = useErrorToast()
  const [voice, setVoice] = useState(e.voices[0]?.key ?? '')
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-local'] })
    qc.invalidateQueries({ queryKey: ['admin-tts'] })
  }
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => put(`/admin/tts/local/${e.id}`, { enabled }),
    onSuccess: refresh,
    onError: fail,
  })
  const testM = useMutation({
    mutationFn: () =>
      post<{ ok: boolean; ms?: number; error?: string; audio?: string; mime?: string }>('/admin/tts/providers/local/test', { voice }),
    onSuccess: (r) => {
      if (!r.ok) return toast(`${S.admin.tts.testFail}: ${r.error ?? ''}`, 'danger')
      toast(S.admin.tts.testOk(r.ms ?? 0))
      player.start({
        key: `tts-test:${voice}`,
        kind: 'voice',
        src: `data:${r.mime};base64,${r.audio}`,
        title: S.admin.tts.testSample(e.label),
      })
    },
    onError: fail,
  })
  const ready = e.status === 'ready'
  return (
    <div className="card-b stack" style={{ gap: 8, borderTop: '1px solid var(--border, rgba(128,128,128,.2))' }}>
      <div className="row between" style={{ gap: 12, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 550 }}>{e.label}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            <span className={`bdg ${ready ? 't-success' : e.status === 'error' ? 't-danger' : ''}`}>
              {S.admin.tts.localVoices.statuses[e.status] ?? e.status}
            </span>
            {' · '}
            {S.admin.tts.localVoices.license}: {e.license}
          </div>
          {e.error ? (
            <div className="muted" style={{ fontSize: 12, wordBreak: 'break-word' }}>
              {e.error}
            </div>
          ) : null}
        </div>
        <Switch
          on={e.enabled && ready}
          disabled={!ready}
          onChange={(v) => toggle.mutate(v)}
          label={`${S.admin.tts.localVoices.enabled}: ${e.label}`}
        />
      </div>
      {ready && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <select
            className="inp"
            aria-label={S.admin.tts.localVoices.voice}
            style={{ maxWidth: 260 }}
            value={voice}
            onChange={(ev) => setVoice(ev.target.value)}
          >
            {e.voices.map((v) => (
              <option key={v.key} value={v.key}>
                {v.label}
              </option>
            ))}
          </select>
          <button type="button" className="btn" disabled={testM.isPending || !voice} onClick={() => testM.mutate()}>
            {testM.isPending ? S.admin.tts.localVoices.testing : S.admin.tts.localVoices.test}
          </button>
        </div>
      )}
    </div>
  )
}

export function LocalCard() {
  const q = useQuery({
    queryKey: ['admin-local'],
    queryFn: () => get<LocalData>('/admin/tts/local'),
    // models load for minutes on the first start: poll while something is not ready
    refetchInterval: (query) => (query.state.data?.engines.some((e) => e.status === 'loading' || e.status === 'idle') ? 5000 : 30000),
  })
  return (
    <section className="card" style={{ overflow: 'hidden' }}>
      <div className="card-h">{S.admin.tts.localVoices.title}</div>
      <div className="card-b">
        <div className="muted" style={{ fontSize: 12.5 }}>
          {S.admin.tts.localVoices.hint}
        </div>
        {q.data && !q.data.configured ? <div className="muted">{S.admin.tts.localVoices.notConfigured}</div> : null}
        {q.data?.configured && !q.data.reachable ? <div className="muted">{S.admin.tts.localVoices.unavailable}</div> : null}
      </div>
      {q.data?.engines.map((e) => (
        <LocalEngineRow key={e.id} e={e} />
      ))}
    </section>
  )
}

interface PiperRow {
  id: string
  key: string
  name: string
  lang: string
  langCode: string
  quality: string
  sizeBytes: number
  speakers: number
  downloaded: boolean
  downloading: { received: number; total: number } | null
  enabled: boolean
  builtin: boolean
}

export function PiperCard() {
  const qc = useQueryClient()
  const toast = useToast()
  const player = usePlayer()
  const fail = useErrorToast()
  const [lang, setLang] = useState('uk')
  const q = useQuery({
    queryKey: ['admin-piper'],
    queryFn: () => get<{ voices: PiperRow[]; languages: string[]; lastFetched: number | null }>('/admin/tts/piper?lang=all'),
    // progress bars while something is being downloaded
    refetchInterval: (query) => (query.state.data?.voices.some((v) => v.downloading) ? 1500 : false),
  })
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-piper'] })
    qc.invalidateQueries({ queryKey: ['admin-tts'] })
  }
  const reload = useMutation({
    mutationFn: () => post('/admin/tts/piper/refresh'),
    onSuccess: () => {
      toast(S.admin.tts.piper.refreshed)
      refresh()
    },
    onError: fail,
  })
  const download = useMutation({ mutationFn: (id: string) => post(`/admin/tts/piper/${id}/download`), onSuccess: refresh, onError: fail })
  const remove = useMutation({ mutationFn: (id: string) => del(`/admin/tts/piper/${id}`), onSuccess: refresh, onError: fail })
  const toggle = useMutation({
    mutationFn: (v: { key: string; enabled: boolean }) => put(`/admin/tts/voices/${encodeURIComponent(v.key)}`, { enabled: v.enabled }),
    onSuccess: refresh,
    onError: fail,
  })
  const test = useMutation({
    mutationFn: (key: string) =>
      post<{ ok: boolean; error?: string; audio?: string; mime?: string }>('/admin/tts/providers/piper/test', { voice: key }),
    onSuccess: (r, key) => {
      if (!r.ok) return toast(`${S.admin.tts.testFail}: ${r.error ?? ''}`, 'danger')
      if (r.audio)
        player.start({ key: `tts-test:${key}`, kind: 'voice', src: `data:${r.mime};base64,${r.audio}`, title: S.admin.tts.testSample(key) })
    },
    onError: fail,
  })
  const [other, setOther] = useState('')
  const tabs = [...LANGS, 'all'].map((id) => ({ id, label: S.admin.tts.piper.langs[id] ?? LANG_NAMES[id as Lang] ?? id }))
  const voices = (q.data?.voices ?? []).filter((v) => (lang === 'all' ? !other || v.lang === other : v.lang === lang))
  return (
    <section className="card">
      <div className="card-h" style={{ justifyContent: 'space-between' }}>
        {S.admin.tts.piper.title}
        <button type="button" className="btn sm" disabled={reload.isPending} onClick={() => reload.mutate()}>
          {S.admin.tts.piper.refresh}
        </button>
      </div>
      <div className="card-b stack" style={{ gap: 12 }}>
        <div className="muted" style={{ fontSize: 12.5 }}>
          {S.admin.tts.piper.hint}
        </div>
        <Seg value={lang} options={tabs} onChange={setLang} label={S.admin.tts.piper.title} style={{ flexWrap: 'wrap' }} />
        {lang === 'all' && (
          <select className="inp" aria-label={S.admin.tts.piper.langs.all} value={other} onChange={(e) => setOther(e.target.value)}>
            <option value="">{S.admin.tts.piper.langs.all}</option>
            {(q.data?.languages ?? []).map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        )}
        {q.isLoading ? (
          <Loading />
        ) : voices.length === 0 ? (
          <div className="muted">{S.admin.tts.piper.empty}</div>
        ) : (
          voices.map((v) => {
            const pct = v.downloading?.total ? Math.min(99, Math.round((v.downloading.received / v.downloading.total) * 100)) : 0
            return (
              <div className="row between" style={{ gap: 10, flexWrap: 'wrap' }} key={v.id}>
                <div style={{ minWidth: 0, flex: '1 1 180px' }}>
                  <div style={{ fontWeight: 550 }}>
                    {v.name}{' '}
                    <span className="mono muted">
                      {v.langCode} · {v.quality}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {fmtBytes(v.sizeBytes)}
                    {v.speakers > 0 ? ` · ${S.admin.tts.piper.speakers(v.speakers)}` : ''}
                    {' · '}
                    {v.downloading
                      ? S.admin.tts.piper.downloading(pct)
                      : v.downloaded
                        ? S.admin.tts.piper.downloaded
                        : S.admin.tts.piper.notDownloaded}
                    {v.builtin ? ` · ${S.admin.tts.piper.builtin}` : ''}
                  </div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  {v.downloaded ? (
                    <>
                      <button type="button" className="btn sm" disabled={test.isPending} onClick={() => test.mutate(v.key)}>
                        {S.admin.tts.piper.test}
                      </button>
                      {!v.builtin && (
                        <button
                          type="button"
                          className="btn sm danger"
                          onClick={() => confirm(S.admin.tts.piper.removeConfirm(v.name)) && remove.mutate(v.id)}
                        >
                          {S.admin.tts.piper.remove}
                        </button>
                      )}
                      <Switch
                        on={v.enabled}
                        onChange={(enabled) => toggle.mutate({ key: v.key, enabled })}
                        label={`${S.admin.tts.piper.enabled}: ${v.name}`}
                      />
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!!v.downloading || download.isPending}
                      onClick={() => download.mutate(v.id)}
                    >
                      {S.admin.tts.piper.download}
                    </button>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

// 'Piper', 'Gemini', ... ; a local voice shows its engine ('local:silero/xenia' -> 'Silero')
