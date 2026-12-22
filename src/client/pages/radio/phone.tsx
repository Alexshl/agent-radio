import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Copy } from 'lucide-react'
import { useId, useState } from 'react'
import { post } from '../../api/client'
import type { Radio } from '../../api/types'
import { usePlayer } from '../../components/Player'
import { Qr } from '../../components/Qr'
import { useToast } from '../../components/Toast'
import { copyText, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'
import { type ListenLinks, relinkAction } from '../../lib/listen-link'

export function PhoneCard({ r }: { r: Radio }) {
  const uid = useId()
  const qc = useQueryClient()
  const toast = useToast()
  const fail = useErrorToast()
  const player = usePlayer()
  const [shown, setShown] = useState(false)
  const regen = useMutation({
    mutationFn: () => post<ListenLinks>('/app/station/regenerate'),
    onSuccess: (links) => {
      // the old URL is dead now: the player of this page takes the new one
      const act = relinkAction(player.current, player.playing || player.loading || player.reconnecting, links)
      if (act.type === 'restart') player.start(act.source)
      else if (act.type === 'stop') player.stop()
      toast(S.radio.regenerated)
      qc.invalidateQueries({ queryKey: ['radio'] })
    },
    onError: fail,
  })
  const masked = r.station.listenUrl.replace(/k=.+$/, 'k=•••••••')
  const copy = async () => toast((await copyText(r.station.listenUrl)) ? S.common.copied : S.common.error)
  return (
    <section className="card">
      <div className="card-h">{S.radio.phone}</div>
      <div className="card-b stack" style={{ gap: 12 }}>
        <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
          <Qr text={r.station.listenUrl} />
          <div className="stack" style={{ gap: 6, minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{S.radio.openVlc}</div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              {S.radio.vlcHint}
            </div>
          </div>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-stream`}>{S.radio.streamLabel}</label>
          <div className="row" style={{ gap: 8 }}>
            <input
              id={`${uid}-stream`}
              className="inp mono"
              value={shown ? r.station.listenUrl : masked}
              readOnly
              style={{ flex: 1, minWidth: 0 }}
              onFocus={() => setShown(true)}
              onBlur={() => setShown(false)}
            />
            <button type="button" className="btn icon" aria-label={S.radio.copyLink} onClick={copy}>
              <Copy size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="row wrap" style={{ gap: 6 }}>
          {S.radio.tags.map((t) =>
            t === '.m3u' ? (
              <a key={t} className="tag" href={r.station.m3uUrl} style={{ color: 'inherit' }}>
                {t}
              </a>
            ) : (
              <span key={t} className="tag">
                {t}
              </span>
            ),
          )}
        </div>
        <button
          type="button"
          style={{
            fontSize: 12.5,
            fontWeight: 550,
            alignSelf: 'flex-start',
            background: 'none',
            border: 0,
            padding: 0,
            color: 'var(--brand-primary)',
            cursor: 'pointer',
          }}
          onClick={() => confirm(S.radio.regenerateConfirm) && regen.mutate()}
        >
          {S.radio.regenerate}
        </button>
      </div>
    </section>
  )
}
