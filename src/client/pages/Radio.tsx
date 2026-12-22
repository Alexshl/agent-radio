import { Pause, Play } from 'lucide-react'
import { Link } from 'react-router'
import { useLive, useRadio } from '../api/hooks'
import { LyricsPanel } from '../components/LyricsPanel'
import { LIVE_KEY, usePlayer } from '../components/Player'
import { ErrorBox, Loading, PageHead } from '../components/ui'
import { S } from '../i18n'
import { Shell } from '../layouts/Shell'
import { fmtWhenInline } from '../lib/format'
import { liveSource } from '../lib/source-info'
import { LearnCard } from './radio/learn'
import { Messages } from './radio/messages'
import { MobileRadio, useNarrow } from './radio/mobile'
import { LiveBadge, NowCard } from './radio/now'
import { PhoneCard } from './radio/phone'
import { SourceCard } from './radio/source'
import { VoiceCard } from './radio/voice'

export function RadioPage() {
  const radio = useRadio()
  const live = useLive(radio.isSuccess)
  const player = usePlayer()
  const listening = player.isPlaying(LIVE_KEY)
  const narrow = useNarrow()
  const r = radio.data
  const voice = r?.voices.find((v) => v.key === (r.settings.voice ?? r.defaultVoice))

  return (
    <Shell crumb={S.nav.radio} wide extra={<LiveBadge live={live.data} listening={listening} />}>
      {radio.isLoading && <Loading />}
      {radio.isError && <ErrorBox error={radio.error} onRetry={() => radio.refetch()} />}
      {r && (
        <>
          <div className="d-only">
            <PageHead
              title={S.radio.title}
              sub={S.radio.sub(r.user.name, voice?.label ?? '—', r.station.duckDb)}
              actions={
                <button type="button" className="btn primary" onClick={() => player.toggle(liveSource(r))}>
                  {listening ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
                  {listening ? S.radio.stopListen : S.radio.listen}
                </button>
              }
            />
          </div>
          <MobileRadio r={r} live={live.data} narrow={narrow} />
          <div className="ar-grid d-only">
            <div className="stack" style={{ gap: 16 }}>
              <NowCard r={r} live={live.data} />
              {!narrow && <LyricsPanel on={r.learn.mode} lang={r.learn.lang} />}
              <SourceCard key={r.station.id} r={r} />
              <Messages r={r} />
            </div>
            <div className="stack" style={{ gap: 16 }}>
              <PhoneCard r={r} />
              <VoiceCard r={r} />
              <LearnCard r={r} />
              <section className="card card-b row between">
                <div>
                  <div style={{ fontWeight: 600 }}>{S.radio.agents}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {S.radio.agentsInfo(r.keys.count, r.keys.lastUsedAt ? fmtWhenInline(r.keys.lastUsedAt) : null, r.keys.lastName)}
                  </div>
                </div>
                <Link to="/connect" style={{ fontSize: 13, fontWeight: 550 }}>
                  {S.radio.connectLink}
                </Link>
              </section>
            </div>
          </div>
        </>
      )}
    </Shell>
  )
}
