import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, MoreHorizontal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { del, get, post, patch } from '../../api/client'
import { useMe } from '../../api/hooks'
import { useToast } from '../../components/Toast'
import { ErrorBox, Loading, Seg, copyText, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { fmtDate, fmtWhen, initials } from '../../lib/format'

const WHEN = { today: S.common.today, yesterday: S.common.yesterday, never: S.common.never }

interface AdminUser {
  id: string
  name: string
  email: string
  role: 'admin' | 'user'
  disabled: boolean
  lastLoginAt: string | null
  keys: number
  sourceType: string
  listeners: number
}
interface PendingInvite {
  id: string
  email: string
  role: string
  expiresAt: string
}

function LinkBanner({ text, url }: { text: string; url: string }) {
  const toast = useToast()
  return (
    <div className="banner t-success" role="status" style={{ alignItems: 'flex-start' }}>
      <div className="stack" style={{ gap: 6, minWidth: 0, flex: 1 }}>
        <div>{text}</div>
        <div className="row" style={{ gap: 8 }}>
          <code
            className="mono"
            style={{
              fontSize: 12,
              padding: '6px 10px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              overflowWrap: 'anywhere',
              color: 'var(--foreground)',
            }}
          >
            {url}
          </code>
          <button
            type="button"
            className="btn icon sm"
            aria-label={S.common.copy}
            onClick={async () => toast((await copyText(url)) ? S.common.copied : S.common.error)}
          >
            <Copy size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}

function RowMenu({ user, me, onReset }: { user: AdminUser; me: string; onReset: (url: string) => void }) {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  const mut = useMutation({
    mutationFn: (b: { role?: string; disabled?: boolean }) => patch(`/admin/users/${user.id}`, b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-users'] }),
    onError: fail,
  })
  const reset = useMutation({
    mutationFn: () => post<{ url: string }>(`/admin/users/${user.id}/reset`),
    onSuccess: (r) => onReset(r.url),
    onError: fail,
  })
  const item = (label: string, fn: () => void, danger = false) => (
    <button
      type="button"
      className={`dd-i${danger ? ' t-danger' : ''}`}
      style={{ background: 'none', border: 0, width: '100%', font: 'inherit', textAlign: 'left' }}
      onClick={() => {
        setOpen(false)
        fn()
      }}
    >
      {label}
    </button>
  )
  return (
    <div className={`dd${open ? ' open' : ''}`} ref={ref}>
      <button
        type="button"
        className="btn icon ghost sm"
        aria-label={S.admin.users.actions}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      <div className="dd-m" style={{ right: 0, left: 'auto', minWidth: 210 }}>
        {user.id !== me &&
          item(user.role === 'admin' ? S.admin.users.makeUser : S.admin.users.makeAdmin, () =>
            mut.mutate({ role: user.role === 'admin' ? 'user' : 'admin' }),
          )}
        {item(S.admin.users.reset, () => reset.mutate())}
        {user.id !== me && (
          <>
            <div className="dd-sep" />
            {item(
              user.disabled ? S.admin.users.enable : S.admin.users.disable,
              () => mut.mutate({ disabled: !user.disabled }),
              !user.disabled,
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function UsersTab() {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const { data: me } = useMe()
  const q = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => get<{ users: AdminUser[]; invites: PendingInvite[] }>('/admin/users'),
    refetchInterval: 15_000,
  })
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<'user' | 'admin'>('user')
  const [days, setDays] = useState(7)
  const [link, setLink] = useState<string | null>(null)
  const [resetLink, setResetLink] = useState<string | null>(null)
  const invite = useMutation({
    mutationFn: () => post<{ url: string }>('/admin/invites', { email, role, days }),
    onSuccess: (r) => {
      setLink(r.url)
      setEmail('')
      qc.invalidateQueries({ queryKey: ['admin-users'] })
    },
    onError: fail,
  })
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/admin/invites/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-users'] }),
  })
  const cols = 'ar-row ar-users'
  return (
    <div className="stack" style={{ gap: 16 }}>
      <section className="card">
        <div className="card-h">{S.admin.users.invite}</div>
        <form
          className="card-b"
          style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}
          onSubmit={(e) => {
            e.preventDefault()
            invite.mutate()
          }}
        >
          <div className="field" style={{ flex: '1 1 200px', minWidth: 0 }}>
            <label htmlFor="ar-inv">{S.admin.users.email}</label>
            <input
              id="ar-inv"
              className="inp"
              type="email"
              required
              placeholder="colleague@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: '1 1 200px', minWidth: 0 }}>
            {/* biome-ignore lint/a11y/noLabelWithoutControl: caption of the segmented control below */}
            <label>{S.admin.users.roleLabel}</label>
            <Seg
              value={role}
              onChange={setRole}
              options={[
                { id: 'user', label: S.admin.users.user },
                { id: 'admin', label: S.admin.users.admin },
              ]}
            />
          </div>
          <div className="field" style={{ flex: '1 1 200px', minWidth: 0 }}>
            <label htmlFor="ar-exp">{S.admin.users.expiry}</label>
            <select id="ar-exp" className="inp" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 1, 30].map((d) => (
                <option key={d} value={d}>
                  {S.admin.users.days(d)}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className="btn primary" disabled={invite.isPending}>
            {S.admin.users.createLink}
          </button>
          {link && (
            <div style={{ flexBasis: '100%' }}>
              <LinkBanner text={S.admin.users.linkReady} url={link} />
            </div>
          )}
          <div className="muted" style={{ fontSize: 12, flexBasis: '100%' }}>
            {S.admin.users.linkHint}
          </div>
        </form>
      </section>
      <section className="card" style={{ overflow: 'hidden' }}>
        <div className="card-h">{S.admin.users.title}</div>
        {resetLink && (
          <div className="card-b" style={{ borderBottom: '1px solid var(--border)' }}>
            <LinkBanner text={S.admin.users.resetReady} url={resetLink} />
          </div>
        )}
        {q.isLoading && <Loading />}
        {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
        <div style={{ overflowX: 'auto' }}>
          <div style={{ minWidth: 780 }}>
            <div className={`${cols} ar-head`}>
              <span>{S.admin.users.name}</span>
              <span>{S.admin.users.role}</span>
              <span>{S.admin.users.station}</span>
              <span>{S.admin.users.keys}</span>
              <span>{S.admin.users.lastLogin}</span>
              <span />
            </div>
            {q.data?.users.map((u) => (
              <div className={cols} key={u.id}>
                <span className="row" style={{ gap: 8 }}>
                  <span className="avatar" style={{ width: 26, height: 26, fontSize: 10.5 }}>
                    {initials(u.name)}
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span className="ell" style={{ display: 'block', fontWeight: 600 }}>
                      {u.name}
                    </span>
                    <span className="muted ell" style={{ fontSize: 12, display: 'block' }}>
                      {u.email}
                    </span>
                  </span>
                </span>
                <span>
                  {u.disabled ? (
                    <span className="bdg t-danger">{S.admin.users.disabledBadge}</span>
                  ) : (
                    <span className={`bdg${u.role === 'admin' ? ' t-primary' : ''}`}>
                      {u.role === 'admin' ? S.admin.users.admin : S.admin.users.user}
                    </span>
                  )}
                </span>
                <span>
                  {u.listeners > 0 ? (
                    <span className="bdg t-success">{S.admin.users.onAir(u.listeners)}</span>
                  ) : (
                    <span className="bdg">{u.sourceType === 'silence' ? S.admin.users.silence : S.admin.users.playing}</span>
                  )}
                </span>
                <span className="mono">{u.keys}</span>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {u.lastLoginAt ? fmtWhen(u.lastLoginAt, WHEN) : S.admin.users.invitePending}
                </span>
                <RowMenu user={u} me={me?.id ?? ''} onReset={setResetLink} />
              </div>
            ))}
            {q.data && q.data.invites.length > 0 && (
              <>
                <div className="ar-row ar-head" style={{ gridTemplateColumns: '1fr' }}>
                  <span>{S.admin.users.pending}</span>
                </div>
                {q.data.invites.map((i) => (
                  <div className="ar-row" style={{ gridTemplateColumns: '1fr auto auto' }} key={i.id}>
                    <span>{i.email}</span>
                    <span className="muted mono" style={{ fontSize: 12 }}>
                      {fmtDate(i.expiresAt)}
                    </span>
                    <button type="button" className="btn sm danger" onClick={() => revoke.mutate(i.id)}>
                      {S.admin.users.revokeInvite}
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
