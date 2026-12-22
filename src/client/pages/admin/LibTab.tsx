import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { get, post, put } from '../../api/client'
import { ErrorBox, Loading, Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { scanNotice, type ScanKept } from '../../lib/scan-notice'
import { fmtBytes } from '../../lib/format'
import type { AdminSettings } from './shared'

interface LibStatus {
  dir: string
  total: number
  totalSize: number
  scanning: boolean
  lastScan: ({ added: number; updated: number; removed: number } & ScanKept) | null
  disk: { freeBytes: number; totalBytes: number } | null
}

export function LibTab() {
  const qc = useQueryClient()
  const fail = useErrorToast()
  const q = useQuery({
    queryKey: ['admin-lib'],
    queryFn: () => get<LibStatus>('/admin/library'),
    refetchInterval: (query) => (query.state.data?.scanning ? 1500 : 15_000),
  })
  const rescan = useMutation({
    mutationFn: (force: boolean) => post(force ? '/admin/library/rescan?force=1' : '/admin/library/rescan'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-lib'] }),
    onError: fail,
  })
  const st = useQuery({ queryKey: ['admin-settings'], queryFn: () => get<AdminSettings>('/admin/settings') })
  const setS = useMutation({
    mutationFn: (b: Partial<AdminSettings>) => put('/admin/settings', b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-settings'] }),
    onError: fail,
  })
  const [quota, setQuota] = useState<string | null>(null)
  if (q.isLoading) return <Loading />
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />
  const l = q.data
  const notice = scanNotice(l.lastScan)
  const low = l.disk ? l.disk.freeBytes < 2 * 1024 ** 3 || l.disk.freeBytes / l.disk.totalBytes < 0.05 : false
  return (
    <section className="card">
      <div className="card-h">{S.admin.lib.title}</div>
      <div className="ar-prov">
        <div className="grow" style={{ flex: 1 }}>
          <div className="mono" style={{ fontSize: 12.5 }}>
            {l.dir}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            {S.admin.lib.scanned(l.total, fmtBytes(l.totalSize))}
            {l.lastScan ? ` · ${S.admin.lib.lastScan(l.lastScan.added, l.lastScan.updated, l.lastScan.removed)}` : ''}
          </div>
        </div>
        <span className={`bdg${l.scanning ? '' : ' t-success'}`}>{l.scanning ? S.admin.lib.scanning : S.admin.lib.ready}</span>
        <button type="button" className="btn sm" disabled={l.scanning || rescan.isPending} onClick={() => rescan.mutate(false)}>
          {S.admin.lib.rescan}
        </button>
      </div>
      {notice && (
        <div className="ar-prov">
          <div className="grow" style={{ flex: 1 }}>
            <div className="muted" style={{ fontSize: 12 }} role="status">
              {notice.reason === 'walk_failed'
                ? S.admin.lib.keptWalkFailed(notice.kept)
                : notice.reason === 'empty'
                  ? S.admin.lib.keptEmpty(notice.kept)
                  : S.admin.lib.keptMany(notice.kept)}
            </div>
          </div>
          {notice.canForce && (
            <button
              type="button"
              className="btn sm danger"
              disabled={l.scanning || rescan.isPending}
              onClick={() => confirm(S.admin.lib.forceConfirm(notice.kept)) && rescan.mutate(true)}
            >
              {S.admin.lib.forceRescan}
            </button>
          )}
        </div>
      )}
      <div className="ar-prov">
        <div className="grow" style={{ flex: 1 }}>
          <div style={{ fontWeight: 600 }}>{S.admin.lib.disk}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            {l.disk ? S.admin.lib.diskFree(fmtBytes(l.disk.freeBytes), fmtBytes(l.disk.totalBytes)) : S.admin.lib.diskUnknown}
          </div>
        </div>
        {l.disk && <span className={`bdg ${low ? 't-danger' : 't-success'}`}>{fmtBytes(l.disk.freeBytes)}</span>}
      </div>
      <div className="ar-prov">
        <div className="grow" style={{ flex: 1 }}>
          <div style={{ fontWeight: 600 }}>{S.admin.lib.allowUserUploads}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            {S.admin.lib.allowUserUploadsHint}
          </div>
        </div>
        {st.data && (
          <Switch
            on={st.data.allowUserUploads}
            label={S.admin.lib.allowUserUploads}
            disabled={setS.isPending}
            onChange={(v) => setS.mutate({ allowUserUploads: v })}
          />
        )}
      </div>
      {st.data && (
        <div className="ar-prov">
          <label htmlFor="up-quota" className="grow" style={{ flex: 1, fontWeight: 600 }}>
            {S.admin.lib.quotaMb}
          </label>
          <input
            id="up-quota"
            className="inp mono"
            type="number"
            min={1}
            style={{ width: 120 }}
            value={quota ?? st.data.uploadQuotaMb}
            onChange={(e) => setQuota(e.target.value)}
            onBlur={() => {
              const n = Math.round(Number(quota))
              if (quota !== null && n >= 1 && n !== st.data?.uploadQuotaMb) setS.mutate({ uploadQuotaMb: n })
              setQuota(null)
            }}
          />
        </div>
      )}
      <div className="card-b">
        <div className="banner" role="status">
          <div>{S.admin.lib.banner}</div>
        </div>
      </div>
    </section>
  )
}
