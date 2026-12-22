import { useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import type { Radio } from '../../api/types'
import { ReplayButton, useReplay } from '../../components/Replay'
import { useRecent } from '../../components/ui'
import { S } from '../../i18n'
import { messageBadge } from '../../lib/message-badge'
import { fmtShortWhen } from '../../lib/format'

const WHEN = { today: S.common.today, yesterday: S.common.yesterday, never: S.common.never }

export function Messages({ r }: { r: Radio }) {
  const qc = useQueryClient()
  const { isPlaying, busy, replay } = useReplay(() => qc.invalidateQueries({ queryKey: ['radio'] }))
  const recent = useRecent(r.messages)
  return (
    <section className="card">
      <div className="card-h" style={{ justifyContent: 'space-between' }}>
        {S.radio.lastMessages}
        <Link to="/history" style={{ fontSize: 12.5, fontWeight: 550 }}>
          {S.radio.allHistory}
        </Link>
      </div>
      <div className="stack" style={{ gap: 0 }}>
        {r.messages.length === 0 && (
          <div className="muted" style={{ padding: '12px 16px' }}>
            {S.radio.noMessagesYet}
          </div>
        )}
        {recent.shown.map((m, i) => (
          <div
            key={m.id}
            className="lrow"
            style={{
              display: 'flex',
              gap: 12,
              alignItems: 'flex-start',
              padding: '12px 16px',
              borderBottom: i < recent.shown.length - 1 ? '1px solid var(--border)' : undefined,
            }}
          >
            <ReplayButton playing={isPlaying(m)} busy={busy === m.id} onClick={() => replay(m)} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 600 }}>{m.session}</span>
                {m.host && (
                  <>
                    <span className="faint">·</span>
                    <span className="muted mono" style={{ fontSize: 12 }}>
                      {m.host}
                    </span>
                  </>
                )}
                <StatusBadge m={m} />
              </div>
              <div style={{ marginTop: 3 }} className={m.status === 'skipped' ? 'muted' : undefined}>
                {m.text}
              </div>
            </div>
            <span className="mono muted" style={{ fontSize: 12 }}>
              {fmtShortWhen(m.createdAt, WHEN)}
            </span>
          </div>
        ))}
        {recent.toggle}
      </div>
    </section>
  )
}

export function StatusBadge({ m }: { m: { status: string; type: string } }) {
  const b = messageBadge(m)
  return <span className={b.tone ? `bdg ${b.tone}` : 'bdg'}>{S.history.badges[b.key]}</span>
}
