import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { del, get, post, put } from '../../api/client'
import { ErrorBox, Loading, Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { fmtDateTime } from '../../lib/format'
import type { AdminSettings } from './shared'

interface PresetRow {
  id: string
  name: string
  description: string
  url: string
  listeners: number
  status: 'ok' | 'fail' | 'unknown'
  failCount: number
  checkedAt: number | null
}

export function PresetsTab() {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const q = useQuery({ queryKey: ['admin-presets'], queryFn: () => get<{ presets: PresetRow[] }>('/admin/presets') })
  const st = useQuery({ queryKey: ['admin-settings'], queryFn: () => get<AdminSettings>('/admin/settings') })
  const [form, setForm] = useState<{ id: string | null; name: string; description: string; url: string } | null>(null)
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-presets'] })

  const checkAll = useMutation({
    mutationFn: () => post('/admin/presets/check', {}),
    // the pass runs in the background: re-read the list while it goes
    onSuccess: () => {
      for (const ms of [5_000, 15_000, 30_000, 60_000, 120_000]) setTimeout(refresh, ms)
    },
    onError: fail,
  })

  const save = useMutation({
    mutationFn: () => {
      if (!form) return Promise.resolve({})
      const body = { name: form.name, description: form.description, url: form.url }
      return form.id ? put(`/admin/presets/${form.id}`, body) : post('/admin/presets', body)
    },
    onSuccess: () => {
      setForm(null)
      refresh()
    },
    onError: fail,
  })
  const remove = useMutation({ mutationFn: (id: string) => del(`/admin/presets/${id}`), onSuccess: refresh, onError: fail })
  const setS = useMutation({
    mutationFn: (b: Partial<AdminSettings>) => put('/admin/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-settings'] }),
    onError: fail,
  })

  if (q.isLoading) return <Loading />
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />
  const badge = (p: PresetRow) => {
    const when = p.checkedAt ? `${S.admin.presets.checkedAt} ${fmtDateTime(p.checkedAt)}` : undefined
    if (p.status === 'ok')
      return (
        <span className="bdg t-success" title={when}>
          {S.admin.presets.ok}
        </span>
      )
    if (p.status === 'fail')
      return (
        <span className="bdg t-danger" title={when}>
          {S.admin.presets.down}
        </span>
      )
    return <span className="bdg">{S.admin.presets.unchecked}</span>
  }
  return (
    <section className="card" style={{ overflow: 'hidden' }}>
      <div className="card-h" style={{ justifyContent: 'space-between' }}>
        {S.admin.presets.title}
        <span className="row" style={{ gap: 8 }}>
          <button type="button" className="btn sm" onClick={() => checkAll.mutate()} disabled={checkAll.isPending}>
            {S.admin.presets.checkAll}
          </button>
          <button type="button" className="btn sm" onClick={() => setForm({ id: null, name: '', description: '', url: '' })}>
            <Plus size={14} aria-hidden="true" />
            {S.admin.presets.add}
          </button>
        </span>
      </div>
      {form && (
        <form
          className="card-b stack"
          style={{ gap: 10, borderBottom: '1px solid var(--border)' }}
          onSubmit={(e) => {
            e.preventDefault()
            save.mutate()
          }}
        >
          <div className="field">
            <label htmlFor="pr-name">{S.admin.presets.name}</label>
            <input id="pr-name" className="inp" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="pr-desc">{S.admin.presets.description}</label>
            <input
              id="pr-desc"
              className="inp"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="pr-url">{S.admin.presets.url}</label>
            <input
              id="pr-url"
              className="inp mono"
              type="url"
              required
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
            />
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="btn primary sm" disabled={save.isPending}>
              {S.common.save}
            </button>
            <button type="button" className="btn sm" onClick={() => setForm(null)}>
              {S.common.cancel}
            </button>
          </div>
        </form>
      )}
      {q.data.presets.map((p) => (
        <div className="ar-prov" key={p.id}>
          <div className="grow" style={{ flex: 1 }}>
            <div style={{ fontWeight: 600 }}>{p.name}</div>
            <div className="mono muted ell" style={{ fontSize: 12 }}>
              {p.url}
            </div>
            {p.checkedAt && (
              <div className="muted" style={{ fontSize: 12 }}>
                {S.admin.presets.checkedAt} {fmtDateTime(p.checkedAt)}
              </div>
            )}
          </div>
          {badge(p)}
          <span className="muted" style={{ fontSize: 12, minWidth: 64, textAlign: 'right' }}>
            {S.admin.presets.listening(p.listeners)}
          </span>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => setForm({ id: p.id, name: p.name, description: p.description, url: p.url })}
          >
            {S.admin.presets.edit}
          </button>
          <button
            type="button"
            className="btn sm danger"
            onClick={() => confirm(`${S.admin.presets.remove}: ${p.name}?`) && remove.mutate(p.id)}
          >
            {S.admin.presets.remove}
          </button>
        </div>
      ))}
      <div className="card-b row between" style={{ gap: 12 }}>
        <div>
          <div style={{ fontWeight: 550 }}>{S.admin.presets.allowOwn}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            {S.admin.presets.allowOwnHint}
          </div>
        </div>
        <Switch
          on={st.data?.allowOwnUrls ?? true}
          onChange={(allowOwnUrls) => setS.mutate({ allowOwnUrls })}
          label={S.admin.presets.allowOwn}
        />
      </div>
    </section>
  )
}
