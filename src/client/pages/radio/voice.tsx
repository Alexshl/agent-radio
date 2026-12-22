import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Volume2 } from 'lucide-react'
import { useId } from 'react'
import { Link } from 'react-router'
import { get, patch, post } from '../../api/client'
import type { Radio } from '../../api/types'
import { useToast } from '../../components/Toast'
import { Switch, useErrorToast } from '../../components/ui'
import { LANGS, LANG_NAMES, S } from '../../i18n'
import { fmtRate } from '../../lib/format'
import { firstVoiceFor, voiceMismatch, voicesForLang } from '../../lib/voice-lang'
import { LevelSlider, LevelsBlock } from './levels'

const PROVIDER_NAME: Record<string, string> = {
  azure: 'Azure',
  piper: S.radio.piperLocal,
  openai: 'OpenAI',
  gemini: 'Gemini',
  local: S.radio.providerLocal,
  remote: S.radio.providerRemote,
}
const LANG_NAME: Record<string, string> = { ...LANG_NAMES, multi: S.radio.voiceMulti }

// "Українська · Mykyta (Piper, high)"
const voiceLabel = (v: { label: string; provider: string; lang: string; quality?: string }) =>
  `${LANG_NAME[v.lang] ?? v.lang.toUpperCase()} · ${v.label} (${PROVIDER_NAME[v.provider] ?? v.provider}${v.quality ? `, ${v.quality}` : ''})`

// the voices of one provider, ordered by language then name
const voiceGroups = (voices: { key: string; label: string; provider: string; lang: string; quality?: string }[]) => {
  const order: string[] = [...LANGS]
  const rank = (l: string) => (order.includes(l) ? order.indexOf(l) : l === 'multi' ? 50 : 99)
  const by = new Map<string, typeof voices>()
  for (const v of voices) by.set(v.provider, [...(by.get(v.provider) ?? []), v])
  return [...by.entries()].map(([provider, list]) => ({
    provider,
    list: [...list].sort((a, b) => rank(a.lang) - rank(b.lang) || a.lang.localeCompare(b.lang) || a.label.localeCompare(b.label)),
  }))
}

export function VoiceCard({ r }: { r: Radio }) {
  const uid = useId()
  const qc = useQueryClient()
  const toast = useToast()
  const fail = useErrorToast()
  const save = useMutation({
    mutationFn: (b: Record<string, unknown>) => patch('/app/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['radio'] }),
    onError: fail,
  })
  const test = useMutation({
    mutationFn: () => post<{ status: 'aired' | 'skipped' | 'queued' | 'waiting' }>('/app/test'),
    onSuccess: (res) => {
      toast(res.status === 'aired' ? S.radio.testAired : res.status === 'waiting' ? S.radio.testWaiting : S.radio.testSkipped)
      qc.invalidateQueries({ queryKey: ['radio'] })
    },
    onError: fail,
  })
  const s = r.settings
  const defaultVoice = r.voices.find((v) => v.key === r.defaultVoice)
  // the picker offers the voices that speak the summary language (plus the one already chosen); a voice that does not is warned about, not swapped
  const pickable = voicesForLang(r.voices, s.lang, s.voice)
  const mismatch = voiceMismatch(r.voices, s.voice ?? r.defaultVoice, s.lang)
  const suggestion = mismatch?.suggestion ?? firstVoiceFor(r.voices, s.lang)
  return (
    <section className="card">
      <div className="card-h">{S.radio.voiceMix}</div>
      <div className="card-b stack" style={{ gap: 14 }}>
        <div className="field">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: caption of the segmented control below */}
          <label>{S.radio.summaryLang}</label>
          <select className="inp" aria-label={S.radio.summaryLang} value={s.lang} onChange={(e) => save.mutate({ lang: e.target.value })}>
            {LANGS.map((l) => (
              <option key={l} value={l}>
                {LANG_NAMES[l]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-voice`}>{S.radio.voice}</label>
          <select
            id={`${uid}-voice`}
            className="inp"
            value={s.voice ?? ''}
            onChange={(e) => save.mutate({ voice: e.target.value || null })}
          >
            <option value="">
              {S.radio.voiceDefault}
              {defaultVoice ? ` (${defaultVoice.label})` : ''}
            </option>
            {voiceGroups(pickable).map((g) => (
              <optgroup key={g.provider} label={PROVIDER_NAME[g.provider] ?? g.provider}>
                {g.list.map((v) => (
                  <option key={v.key} value={v.key}>
                    {voiceLabel(v)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {mismatch && (
            <div className="muted" role="alert" style={{ fontSize: 12.5, marginTop: 6 }}>
              {S.radio.voiceLangMismatch(mismatch.current.label, LANG_NAMES[s.lang as keyof typeof LANG_NAMES] ?? s.lang)}
              {suggestion && (
                <>
                  {' '}
                  <button type="button" className="btn sm" disabled={save.isPending} onClick={() => save.mutate({ voice: suggestion.key })}>
                    {S.radio.voiceLangUse(suggestion.label)}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <Link to="/pronunciation" style={{ fontSize: 13, fontWeight: 550, color: 'var(--brand-primary)' }}>
          {S.radio.pronunciationLink}
        </Link>
        <LevelSlider
          id={`${uid}-rate`}
          label={S.radio.speechRate}
          min={0.8}
          max={1.6}
          step={0.05}
          format={fmtRate}
          value={r.settings.speechRate}
          onSave={(speechRate) => save.mutate({ speechRate })}
        />
        <div className="stack" style={{ gap: 12 }}>
          <div className="row between" style={{ gap: 12 }}>
            <div style={{ fontWeight: 550 }}>{S.radio.levelsTitle}</div>
            <button
              type="button"
              style={{
                fontSize: 12.5,
                fontWeight: 550,
                background: 'none',
                border: 0,
                padding: 0,
                color: 'var(--brand-primary)',
                cursor: 'pointer',
              }}
              onClick={() => save.mutate({ musicGainDb: 0, voiceGainDb: 0, duckDb: 14 })}
            >
              {S.radio.levelsReset}
            </button>
          </div>
          <LevelsBlock r={r} idPrefix={`${uid}-ar`} />
          <LevelSlider
            id={`${uid}-duck`}
            label={S.radio.duckLabel}
            min={-30}
            max={0}
            value={-r.station.duckDb}
            onSave={(v) => save.mutate({ duckDb: -v })}
          />
          <div className="row" style={{ gap: 10, alignItems: 'center' }}>
            <button type="button" className="btn" disabled={test.isPending} onClick={() => test.mutate()}>
              <Volume2 size={16} aria-hidden="true" />
              {S.radio.levelsTest}
            </button>
            <span className="muted" style={{ fontSize: 12 }}>
              {S.radio.levelsTestHint}
            </span>
          </div>
        </div>
        <div className="row between" style={{ gap: 16 }}>
          <div>
            <div style={{ fontWeight: 550 }}>{S.radio.chime}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {S.radio.chimeHint}
            </div>
          </div>
          <Switch on={r.station.chime} onChange={(chime) => save.mutate({ chime })} label={S.radio.chime} />
        </div>
        <div className="row between" style={{ gap: 16 }}>
          <div>
            <div style={{ fontWeight: 550 }}>{S.radio.speakSession}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {S.radio.speakSessionHint}
            </div>
          </div>
          <Switch on={s.speakSession} onChange={(speakSession) => save.mutate({ speakSession })} label={S.radio.speakSession} />
        </div>
        <div className="row between" style={{ gap: 16 }}>
          <div>
            <div style={{ fontWeight: 550 }}>{S.radio.translateMessages}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {S.radio.translateMessagesHint}
            </div>
          </div>
          <Switch
            on={s.translateMessages}
            onChange={(translateMessages) => save.mutate({ translateMessages })}
            label={S.radio.translateMessages}
          />
        </div>
      </div>
    </section>
  )
}
