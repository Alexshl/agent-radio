import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Mic, Music, Speech } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { patch } from '../../api/client'
import type { Radio } from '../../api/types'
import { Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { fmtDb } from '../../lib/format'

// The Levels block: voice level, music (on/off switch + level) and conversation mode (wait for a voice reply). Shared by the radio page and the remote.
export function LevelsBlock({ r, idPrefix }: { r: Radio; idPrefix: string }) {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const save = useMutation({
    mutationFn: (b: Record<string, unknown>) => patch('/app/settings', b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['radio'] })
      qc.invalidateQueries({ queryKey: ['live'] })
    },
    onError: fail,
  })
  const musicOn = r.station.musicOn
  const icon = { size: 20, 'aria-hidden': true as const, style: { flex: 'none' as const, color: 'var(--brand-primary)' } }
  const hint = { fontSize: 12.5, lineHeight: 1.45, marginTop: 6 }
  return (
    <div className="stack lv-block" style={{ gap: 16 }}>
      <div className="lv-row">
        <div className="row" style={{ gap: 12, alignItems: 'center' }}>
          <Speech {...icon} />
          <div style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{S.radio.voiceLevelLabel}</div>
        </div>
        <LevelSlider
          id={`${idPrefix}-voice-gain`}
          label={S.radio.voiceLevelLabel}
          under
          min={-12}
          max={12}
          value={r.station.voiceGainDb}
          onSave={(voiceGainDb) => save.mutate({ voiceGainDb })}
        />
      </div>
      <div className="lv-row">
        <div className="row" style={{ gap: 12, alignItems: 'center' }}>
          <Music {...icon} />
          <div style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{S.remote.musicSwitch}</div>
          <Switch on={musicOn} disabled={save.isPending} label={S.remote.musicSwitch} onChange={(v) => save.mutate({ musicOn: v })} />
        </div>
        <LevelSlider
          id={`${idPrefix}-music-gain`}
          label={S.radio.musicLabel}
          under
          disabled={!musicOn}
          min={-30}
          max={6}
          value={r.station.musicGainDb}
          onSave={(musicGainDb) => save.mutate({ musicGainDb })}
        />
        {!musicOn && (
          <div className="muted" style={hint}>
            {S.remote.musicOffHint}
          </div>
        )}
        {musicOn && r.station.source.type === 'silence' && (
          <div className="muted" style={hint}>
            {S.remote.musicPickSource}
          </div>
        )}
      </div>
      <div className="lv-row">
        <div className="row" style={{ gap: 12, alignItems: 'center' }}>
          <Mic {...icon} />
          <div style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{S.remote.waitVoiceSwitch}</div>
          <Switch
            on={r.settings.waitVoiceReply}
            disabled={save.isPending}
            label={S.remote.waitVoiceSwitch}
            onChange={(v) => save.mutate({ waitVoiceReply: v })}
          />
        </div>
        <div className="muted" style={hint}>
          {S.remote.waitVoiceHint}
        </div>
      </div>
    </div>
  )
}

// Range slider with a live value in mono; the change is sent 300 ms after the last movement and applies on air at once.
export function LevelSlider({
  id,
  label,
  min,
  max,
  value,
  onSave,
  step = 1,
  format = fmtDb,
  under,
  disabled,
}: {
  id: string
  label: string
  min: number
  max: number
  value: number
  onSave: (v: number) => void
  step?: number
  format?: (v: number) => string
  under?: boolean
  disabled?: boolean
}) {
  const [v, setV] = useState(value)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setV(value), [value])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  const change = (n: number) => {
    setV(n)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => onSave(n), 300)
  }
  if (under) {
    return (
      <div className={`field lv-slider${disabled ? ' off' : ''}`}>
        <input
          id={id}
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={v}
          disabled={disabled}
          onChange={(e) => change(Number(e.target.value))}
        />
        <span className="mono muted lv-val" aria-hidden="true">
          {format(v)}
        </span>
      </div>
    )
  }
  return (
    <div className="field">
      <label htmlFor={id}>
        {label} <span className="mono">{format(v)}</span>
      </label>
      <input id={id} type="range" min={min} max={max} step={step} value={v} onChange={(e) => change(Number(e.target.value))} />
    </div>
  )
}
