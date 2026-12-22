import { Pause, Play, Settings2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Live, Radio, Source } from '../../api/types'
import { LyricsPanel } from '../../components/LyricsPanel'
import { LIVE_KEY, usePlayer } from '../../components/Player'
import { VoiceReply } from '../../components/VoiceReply'
import { useRecent } from '../../components/ui'
import { S } from '../../i18n'
import { fmtTime } from '../../lib/format'
import { liveSource, sourceInfo } from '../../lib/source-info'
import { LearnCard } from './learn'
import { PhoneCard } from './phone'
import { SourceCard, useSetSource } from './source'
import { VoiceCard } from './voice'

// the lyrics panel sits in the mobile column or in the desktop one: only one of them is mounted
export function useNarrow() {
  const q = '(max-width: 760px)'
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches)
  useEffect(() => {
    const m = window.matchMedia(q)
    const fn = () => setNarrow(m.matches)
    m.addEventListener('change', fn)
    return () => m.removeEventListener('change', fn)
  }, [])
  return narrow
}

export function MobileRadio({ r, live, narrow }: { r: Radio; live?: Live; narrow: boolean }) {
  const [replyActive, setReplyActive] = useState<string | null>(null)
  const recent = useRecent(r.messages, replyActive)
  const player = usePlayer()
  const listening = player.isPlaying(LIVE_KEY)
  const setSource = useSetSource()
  const info = sourceInfo(r)
  const src = r.station.source
  const voice = r.voices.find((v) => v.key === (r.settings.voice ?? r.defaultVoice))
  const chips: { id: string; label: string; active: boolean; source: Source }[] = [
    ...r.presets.map((p) => ({
      id: p.id,
      label: p.name.replace(/^.*·\s*/, ''),
      active: src.type === 'relay' && src.url === p.url,
      source: { type: 'relay', url: p.url, name: p.name } as Source,
    })),
    ...r.playlists.map((p) => ({
      id: p.id,
      label: p.name,
      active: src.type === 'userplaylist' && src.playlistId === p.id,
      source: { type: 'userplaylist', playlistId: p.id } as Source,
    })),
  ]
  return (
    <div className="m-only stack" style={{ gap: 14 }}>
      <section
        className="card card-b stack m-card"
        style={{ gap: 14, alignItems: 'center', textAlign: 'center', padding: '22px 16px', position: 'relative' }}
      >
        <button
          type="button"
          className="btn icon ghost"
          aria-label={S.radio.mobileSettingsAria}
          style={{ position: 'absolute', top: 10, right: 10, width: 44, height: 44 }}
          onClick={() => document.getElementById('m-settings')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        >
          <Settings2 size={18} aria-hidden="true" />
        </button>
        <span
          className={`bdg${listening ? ' t-success' : ''}`}
          style={{ maxWidth: 'calc(100% - 100px)', whiteSpace: 'normal', borderRadius: 14, textAlign: 'left' }}
        >
          {listening ? S.radio.youListen : S.radio.stopped}
        </span>
        <button
          type="button"
          className="m-play"
          aria-label={listening ? S.radio.stopAria : S.radio.playAria}
          onClick={() => player.toggle(liveSource(r))}
        >
          {listening ? (
            <Pause size={34} aria-hidden="true" fill="currentColor" />
          ) : (
            <Play size={34} aria-hidden="true" fill="currentColor" />
          )}
        </button>
        <div>
          <div style={{ fontSize: 16, fontWeight: 650 }}>{live?.title && live.file ? live.title : info.name}</div>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {S.radio.mobileVoiceLine(voice?.label ?? '—', r.station.duckDb)}
          </div>
        </div>
      </section>

      <LyricsPanel on={r.learn.mode && narrow} lang={r.learn.lang} />

      <div className="lbl">{S.radio.mobileMusic}</div>
      <div className="m-chips">
        {chips.map((c) => (
          <button type="button" key={c.id} className={`m-chip${c.active ? ' on' : ''}`} onClick={() => setSource.mutate(c.source)}>
            {c.label}
          </button>
        ))}
      </div>

      <div className="lbl">{S.radio.lastMessages}</div>
      <section className="card" style={{ overflow: 'hidden' }}>
        {r.messages.length === 0 && (
          <div className="muted" style={{ padding: '11px 14px' }}>
            {S.radio.noMessagesYet}
          </div>
        )}
        {recent.shown.map((m) => (
          <div className="m-msg" key={m.id}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row between">
                <span style={{ fontWeight: 600 }}>{m.host ? `${m.session} · ${m.host}` : m.session}</span>
                <span className="mono muted" style={{ fontSize: 11.5 }}>
                  {fmtTime(m.createdAt)}
                </span>
              </div>
              <div style={{ fontSize: 13, marginTop: 2 }}>{m.text}</div>
            </div>
            {m.canReply && <VoiceReply messageId={m.id} activeId={replyActive} setActiveId={setReplyActive} />}
          </div>
        ))}
        {recent.toggle}
      </section>
      <div id="m-settings" className="lbl" style={{ scrollMarginTop: 64 }}>
        {S.radio.mobileSettings}
      </div>
      <VoiceCard r={r} />
      <LearnCard r={r} />
      <PhoneCard r={r} />
      <SourceCard key={r.station.id} r={r} />
    </div>
  )
}
