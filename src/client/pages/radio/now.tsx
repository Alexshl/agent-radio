import type { Live, Radio } from '../../api/types'
import { S } from '../../i18n'
import { fmtWhenInline } from '../../lib/format'
import { sourceInfo } from '../../lib/source-info'

export function LiveBadge({ live, listening }: { live?: Live; listening: boolean }) {
  if (!live?.up) {
    return (
      <span className="ar-live off">
        <i />
        {S.radio.offAir}
      </span>
    )
  }
  const n = live.listeners + (listening && live.listeners === 0 ? 1 : 0)
  return (
    <span className={`ar-live${n === 0 ? ' off' : ''}`}>
      <i />
      {S.radio.liveListeners(n)}
    </span>
  )
}

const BARS = [60, 72, 55, 80, 30, 90, 70, 95, 64, 35, 62, 78, 58, 70].map((h, i) => ({ h, id: `bar-${i}` }))

export function NowCard({ r, live }: { r: Radio; live?: Live }) {
  const info = sourceInfo(r)
  const last = r.messages[0]
  const aired = r.messages.find((m) => m.status === 'aired')
  const badge = live?.file ? S.radio.sourceTypeFile : info.badge
  return (
    <section className="card">
      <div className="card-h" style={{ justifyContent: 'space-between' }}>
        {S.radio.onAir}
        <span className="tag t-primary">{badge}</span>
      </div>
      <div className="card-b" style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 260px', minWidth: 0 }} className="stack">
          <div style={{ fontSize: 18, fontWeight: 650, letterSpacing: '-0.01em' }}>{live?.file && live.title ? live.title : info.name}</div>
          {live?.file ? <div className="muted">{S.radio.fileOnAir}</div> : live?.title && <div className="muted">{live.title}</div>}
          <div className="muted" style={{ fontSize: 12 }}>
            {last ? S.radio.lastMessage(fmtWhenInline((aired ?? last).createdAt)) : S.radio.noMessagesYet}
          </div>
        </div>
        <div className={`ar-meter${live?.up && live.listeners > 0 ? ' live' : ''}`} style={{ flex: '0 1 220px' }} aria-hidden="true">
          {BARS.map((b, i) => (
            <span
              key={b.id}
              className={i >= 5 && i <= 8 ? 'v' : undefined}
              style={{ height: `${b.h}%`, animationDelay: `${(i % 5) * 0.15}s` }}
            />
          ))}
        </div>
      </div>
    </section>
  )
}
