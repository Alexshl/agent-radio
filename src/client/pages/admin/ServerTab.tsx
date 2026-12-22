import { useMutation, useQuery } from '@tanstack/react-query'
import { get, post } from '../../api/client'
import { useToast } from '../../components/Toast'
import { ErrorBox, Loading, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'

export interface ServerInfo {
  engine: { up: boolean; stations: number }
  listeners: number
  publicUrl: string
  messagesToday: number
  skippedToday: number
  users: number
  version: string
}

export function ServerTab() {
  const toast = useToast()
  const fail = useErrorToast()
  const q = useQuery({ queryKey: ['admin-server'], queryFn: () => get<ServerInfo>('/admin/server'), refetchInterval: 10_000 })
  const restart = useMutation({
    mutationFn: () => post('/admin/engine/restart'),
    onSuccess: () => toast(S.admin.server.restarted),
    onError: fail,
  })
  if (q.isLoading) return <Loading />
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />
  const s = q.data
  return (
    <div className="ar-two">
      <section className="card">
        <div className="card-h">{S.admin.server.state}</div>
        <div className="card-b stack" style={{ gap: 10 }}>
          <div className="row between">
            <span className="muted">{S.admin.server.engine}</span>
            <span className={`bdg ${s.engine.up ? 't-success' : 't-danger'}`}>
              {s.engine.up ? S.admin.server.engineUp(s.engine.stations) : S.admin.server.engineDown}
            </span>
          </div>
          <div className="row between">
            <span className="muted">{S.admin.server.address}</span>
            <span className="mono" style={{ fontSize: 12.5 }}>
              {s.publicUrl}
            </span>
          </div>
          <div className="row between">
            <span className="muted">{S.admin.server.messagesToday}</span>
            <span className="mono">{S.admin.server.messagesLine(s.messagesToday, s.skippedToday)}</span>
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">{S.admin.server.maintenance}</div>
        <div className="card-b stack" style={{ gap: 10 }}>
          <button
            type="button"
            className="btn"
            style={{ alignSelf: 'flex-start' }}
            disabled={restart.isPending}
            onClick={() => confirm(S.admin.server.restartConfirm) && restart.mutate()}
          >
            {S.admin.server.restart}
          </button>
          <a className="btn" style={{ alignSelf: 'flex-start' }} href="/api/admin/backup" download>
            {S.admin.server.backup}
          </a>
          <div className="muted" style={{ fontSize: 12 }}>
            {S.admin.server.restartHint}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            {S.admin.server.backupHint}
          </div>
        </div>
      </section>
    </div>
  )
}
