import { useMutation, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Info } from 'lucide-react'
import { Link } from 'react-router'
import { patch } from '../../api/client'
import type { Radio } from '../../api/types'
import { Seg, Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { langName } from '../../lib/lang-name'

// "Learn a language": a spoken intro before songs of an own playlist, lyrics and translation in the player
export function LearnCard({ r }: { r: Radio }) {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const l = r.learn
  const save = useMutation({
    mutationFn: (b: { learnMode?: boolean; learnEvery?: number }) => patch('/app/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['radio'] }),
    onError: fail,
  })
  // only turning it on needs a playlist and a model; an enabled mode can always be switched off
  const blocked = !l.mode && (!l.available || !l.configured)
  const every = (['1', '2', '3'] as const).includes(String(l.every) as '1') ? (String(l.every) as '1' | '2' | '3') : '1'
  return (
    <section className="card">
      <div className="card-b stack" style={{ gap: 12 }}>
        <div className="row ln-row" style={{ gap: 12, alignItems: 'flex-start' }}>
          <BookOpen size={20} aria-hidden="true" style={{ flex: 'none', color: 'var(--brand-primary)', marginTop: 2 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{S.learn.title}</div>
            <div className="muted" style={{ fontSize: 12.5, lineHeight: 1.45, marginTop: 2 }}>
              {S.learn.settingsHint}
            </div>
          </div>
          <Switch
            on={l.mode}
            disabled={blocked || save.isPending}
            label={S.learn.title}
            onChange={(learnMode) => save.mutate({ learnMode })}
          />
        </div>
        {!l.available && (
          <div className="ln-hint" role="note">
            <Info size={15} aria-hidden="true" />
            <span>{S.learn.needPlaylist}</span>
          </div>
        )}
        {!l.configured && (
          <div className="ln-hint" role="note">
            <Info size={15} aria-hidden="true" />
            <span>{S.learn.noModel}</span>
          </div>
        )}
        {l.mode && (
          <div className="ln-sub">
            <div className="stack" style={{ gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 550 }}>{S.learn.every}</div>
              <Seg
                className="ln-freq"
                value={every}
                label={S.learn.every}
                options={[
                  { id: '1', label: S.learn.everyAll },
                  { id: '2', label: S.learn.everyTwo },
                  { id: '3', label: S.learn.everyThree },
                ]}
                onChange={(v) => save.mutate({ learnEvery: Number(v) })}
              />
            </div>
            <div className="ln-kv">
              <span className="muted">{S.learn.translateTo}</span>
              <span>{S.learn.translateValue(langName(l.lang))}</span>
            </div>
            <div className="ln-kv">
              <span className="muted">{S.learn.progress}</span>
              <span>{S.learn.progressValue(l.processed, l.total)}</span>
            </div>
          </div>
        )}
        <Link
          to="/learn"
          style={{
            fontSize: 13,
            fontWeight: 550,
            color: 'var(--brand-primary)',
            minHeight: 44,
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          {S.learn.archiveLink}
        </Link>
      </div>
    </section>
  )
}
