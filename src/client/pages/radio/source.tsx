import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen, Music, Radio as RadioIcon } from 'lucide-react'
import { useId, useState } from 'react'
import { Link } from 'react-router'
import { get, post, put } from '../../api/client'
import type { Radio, Source, FolderNode } from '../../api/types'
import { useToast } from '../../components/Toast'
import { Seg, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { fmtTotal } from '../../lib/format'
import { hostOf } from '../../lib/source-info'
import { presetDescription } from '../../lib/preset-text'

type Tab = 'stations' | 'playlists' | 'url'

// A folder of the library as the music bed: an auto-generated playlist that follows the library (rewritten after every scan).
function FolderSource({ src, setSource }: { src: Source; setSource: ReturnType<typeof useSetSource> }) {
  const folders = useQuery({
    queryKey: ['library-folders'],
    queryFn: () => get<{ folders: FolderNode[]; total: number }>('/app/library/folders'),
  })
  const active = src.type === 'playlist' ? src : null
  const [dir, setDir] = useState(active?.dir ?? '')
  const [order, setOrder] = useState<'shuffle' | 'ordered'>(active?.order ?? 'shuffle')
  const list = folders.data?.folders ?? []
  return (
    <div className={`ar-src stack${active ? ' on' : ''}`} style={{ gap: 10, cursor: 'default', alignItems: 'stretch' }}>
      <div className="row" style={{ gap: 10 }}>
        <FolderOpen size={18} aria-hidden="true" style={{ flex: 'none', color: 'var(--brand-primary)' }} />
        <span style={{ flex: 1 }}>
          <span style={{ display: 'block', fontWeight: 600 }}>{S.radio.folderTitle}</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {S.radio.folderSub}
          </span>
        </span>
        <span className="tag">{S.radio.sourceTypeFolder}</span>
      </div>
      <div className="row wrap" style={{ gap: 8 }}>
        <select
          className="inp"
          aria-label={S.radio.folderSelect}
          style={{ flex: '1 1 200px', width: 'auto' }}
          value={dir}
          onChange={(e) => setDir(e.target.value)}
        >
          <option value="">{S.library.allTracks}</option>
          {list.map((f) => (
            <option key={f.path} value={f.path}>
              {`${'\u00a0\u00a0'.repeat(f.depth)}${f.name} (${f.count})`}
            </option>
          ))}
        </select>
        <Seg
          value={order}
          label={S.library.order}
          options={[
            { id: 'shuffle', label: S.library.shuffle },
            { id: 'ordered', label: S.library.ordered },
          ]}
          onChange={setOrder}
        />
        <button
          type="button"
          className="btn primary"
          disabled={setSource.isPending || (folders.data?.total ?? 0) === 0}
          onClick={() => setSource.mutate({ type: 'playlist', dir, order })}
        >
          {S.radio.folderOn}
        </button>
      </div>
    </div>
  )
}

function initialTab(r: Radio): Tab {
  const src = r.station.source
  if (src.type === 'silence') return 'stations'
  if (src.type === 'userplaylist' || src.type === 'playlist') return 'playlists'
  return r.presets.some((p) => p.url === src.url) ? 'stations' : 'url'
}

export function useSetSource() {
  const qc = useQueryClient()
  const toast = useToast()
  const fail = useErrorToast()
  return useMutation({
    mutationFn: (source: Source) => put('/app/station/source', source),
    onSuccess: () => {
      toast(S.radio.sourceChanged)
      qc.invalidateQueries({ queryKey: ['radio'] })
      qc.invalidateQueries({ queryKey: ['live'] })
    },
    onError: fail,
  })
}

export function SourceCard({ r }: { r: Radio }) {
  // the page mounts the card twice (desktop and phone layouts): ids must not repeat
  const uid = useId()
  const setSource = useSetSource()
  const [tab, setTab] = useState<Tab>(() => initialTab(r))
  const src = r.station.source
  const [url, setUrl] = useState(src.type === 'relay' && !r.presets.some((p) => p.url === src.url) ? src.url : '')
  const [urlState, setUrlState] = useState<'ok' | 'bad' | 'blocked' | null>(null)
  const fail = useErrorToast()

  const check = useMutation({
    mutationFn: () => post<{ status: 'ok' | 'blocked' | 'down' }>('/app/check-url', { url }),
    onSuccess: (res) => setUrlState(res.status === 'ok' ? 'ok' : res.status === 'blocked' ? 'blocked' : 'bad'),
    onError: fail,
  })

  const tabs: { id: Tab; label: string }[] = [
    { id: 'stations', label: S.radio.sourceTabs.stations },
    { id: 'playlists', label: S.radio.sourceTabs.playlists },
    ...(r.allowOwnUrls ? [{ id: 'url' as Tab, label: S.radio.sourceTabs.url }] : []),
  ]
  const ownRelay = src.type === 'relay' && !r.presets.some((p) => p.url === src.url) ? src : null
  const relayIcon = <RadioIcon size={18} aria-hidden="true" style={{ flex: 'none', color: 'var(--brand-primary)' }} />

  return (
    <section className="card">
      <div className="card-h">{S.radio.musicTitle}</div>
      <div className="card-b stack" style={{ gap: 14 }}>
        <Seg value={tab} options={tabs} onChange={setTab} label={S.radio.sourceLabel} />

        {tab === 'stations' && (
          <div className="stack" style={{ gap: 8 }}>
            {r.presets.length === 0 && !ownRelay && <div className="muted">{S.radio.noPresets}</div>}
            {r.presets.map((p) => (
              <button
                type="button"
                key={p.id}
                className={`ar-src${src.type === 'relay' && src.url === p.url ? ' on' : ''}`}
                onClick={() => setSource.mutate({ type: 'relay', url: p.url, name: p.name })}
              >
                {relayIcon}
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 600 }}>{p.name}</span>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {presetDescription(p, S.radio.presetDesc)}
                  </span>
                </span>
                <span className="tag">{S.radio.presetBadge}</span>
              </button>
            ))}
            {ownRelay && (
              <button type="button" className="ar-src on" onClick={() => setTab('url')}>
                {relayIcon}
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 600 }}>{ownRelay.name ?? hostOf(ownRelay.url)}</span>
                  <span className="muted ell" style={{ fontSize: 12, display: 'block' }}>
                    {hostOf(ownRelay.url)}
                  </span>
                </span>
                <span className="tag">{S.radio.sourceTypeRelay}</span>
              </button>
            )}
          </div>
        )}

        {tab === 'playlists' && (
          <div className="stack" style={{ gap: 8 }}>
            {r.playlists.length === 0 && <div className="muted">{S.radio.noPlaylists}</div>}
            {r.playlists.map((p) => (
              <button
                type="button"
                key={p.id}
                className={`ar-src${src.type === 'userplaylist' && src.playlistId === p.id ? ' on' : ''}`}
                onClick={() => setSource.mutate({ type: 'userplaylist', playlistId: p.id })}
              >
                <Music size={18} aria-hidden="true" style={{ flex: 'none', color: 'var(--brand-primary)' }} />
                <span style={{ flex: 1 }}>
                  <span style={{ display: 'block', fontWeight: 600 }}>{p.name}</span>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {S.radio.playlistInfo(
                      p.count,
                      fmtTotal(p.durationSec),
                      p.orderMode === 'shuffle' ? S.radio.modeShuffle : S.radio.modeOrdered,
                    )}
                  </span>
                </span>
                <span className="tag">{S.radio.playlistBadge}</span>
              </button>
            ))}
            <FolderSource src={src} setSource={setSource} />
            <Link to="/library" style={{ fontSize: 12.5, fontWeight: 550 }}>
              {S.radio.buildPlaylist}
            </Link>
          </div>
        )}

        {tab === 'url' && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="field">
              <label htmlFor={`${uid}-url`}>{S.radio.urlLabel}</label>
              <input
                id={`${uid}-url`}
                className="inp mono"
                type="url"
                placeholder="https://"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value)
                  setUrlState(null)
                }}
              />
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn primary"
                disabled={!url || setSource.isPending}
                onClick={() => setSource.mutate({ type: 'relay', url, name: hostOf(url) })}
              >
                {S.radio.urlOn}
              </button>
              <button type="button" className="btn" disabled={!url || check.isPending} onClick={() => check.mutate()}>
                {S.radio.urlCheck}
              </button>
              {urlState && (
                <span className={`bdg ${urlState === 'ok' ? 't-success' : 't-danger'}`}>
                  {urlState === 'ok' ? S.radio.urlOk : urlState === 'blocked' ? S.radio.urlBlocked : S.radio.urlBad}
                </span>
              )}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {S.radio.urlHint}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
