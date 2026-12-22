import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { post } from '../api/client'
import { S } from '../i18n'
import { diagRecord, resumeOnActiveEnabled, startDiag } from '../lib/diag'
import { lockScreenText } from '../lib/lock-screen'
import { getPlayerId, PlayerController, type PlayerSource, type PlayerState } from '../lib/player-controller'
import type { QualitySetting } from '../lib/stream-quality'
import { PlayerBar } from './PlayerBar'
import { useToast } from './Toast'

export interface PlayerApi extends PlayerState {
  // starts the source (the previous one stops); the same source again toggles
  toggle: (source: PlayerSource) => void
  start: (source: PlayerSource) => void
  pause: () => void
  resume: () => void
  stop: () => void
  seek: (seconds: number) => void
  // live stream: jump to the newest audio
  goLive: () => void
  setVolume: (v: number) => void
  setMuted: (m: boolean) => void
  // per-device stream quality (auto / high / low)
  setQuality: (q: QualitySetting) => void
  isPlaying: (key: string) => boolean
  // the live station stream of the user is playing
  playing: boolean
}

const EMPTY: PlayerState = {
  current: null,
  playing: false,
  loading: false,
  position: 0,
  duration: 0,
  lag: 0,
  volume: 1,
  muted: false,
  reconnecting: false,
  quality: 'auto',
  activeQuality: 'high',
}
const noop = () => {}
const Ctx = createContext<PlayerApi>({
  ...EMPTY,
  toggle: noop,
  start: noop,
  pause: noop,
  resume: noop,
  stop: noop,
  seek: noop,
  goLive: noop,
  setVolume: noop,
  setMuted: noop,
  setQuality: noop,
  isPlaying: () => false,
})
export const usePlayer = () => useContext(Ctx)

// The key of the user's live stream
export const LIVE_KEY = 'live'

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(t.tagName) || t.isContentEditable || ['tab', 'switch', 'button'].includes(t.role ?? ''))

// The only <audio> of the app, kept alive while the user moves between pages, and the bar that controls it.
export function PlayerProvider({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLAudioElement>(null)
  const ctl = useRef<PlayerController | null>(null)
  const toast = useToast()
  // the song of the moment and the station name of a live stream, reported by the bar (it owns the queries)
  const [liveInfo, setLiveInfo] = useState({ song: '', sourceName: '' })
  const onLive = useCallback((info: { song: string; sourceName: string }) => setLiveInfo(info), [])

  // one controller for the lifetime of the page (the element exists after the first render)
  const getController = useCallback(() => {
    if (!ctl.current && ref.current) {
      let storage: Storage | null = null
      try {
        storage = window.localStorage
      } catch {
        storage = null
      }
      let session: Storage | null = null
      try {
        session = window.sessionStorage
      } catch {
        session = null
      }
      ctl.current = new PlayerController(ref.current, storage, undefined, undefined, getPlayerId(session))
      ctl.current.onError = () => toast(S.player.error, 'danger')
      const diag = startDiag(ref.current)
      if (diag) ctl.current.onTrace = diag.record
      ctl.current.resumeOnActive = resumeOnActiveEnabled(window.location.search, storage)
    }
    return ctl.current
  }, [toast])
  const subscribe = useCallback((fn: () => void) => getController()?.subscribe(fn) ?? noop, [getController])
  const state = useSyncExternalStore(
    subscribe,
    () => ctl.current?.getState() ?? EMPTY,
    () => EMPTY,
  )

  const api = useMemo<PlayerApi>(() => {
    const c = () => ctl.current
    return {
      ...state,
      toggle: (s) => c()?.toggle(s),
      start: (s) => c()?.start(s),
      pause: () => c()?.pause(),
      resume: () => c()?.resume(),
      stop: () => c()?.stop(),
      seek: (t) => c()?.seek(t),
      goLive: () => c()?.goLive(),
      setVolume: (v) => c()?.setVolume(v),
      setMuted: (m) => c()?.setMuted(m),
      setQuality: (q) => c()?.setQuality(q),
      isPlaying: (key) => state.current?.key === key && state.playing,
    }
  }, [state])

  // room for the bar below the page content
  useEffect(() => {
    document.body.classList.toggle('has-player', !!state.current)
    return () => document.body.classList.remove('has-player')
  }, [state.current])

  // lock screen / media keys
  const cur = state.current
  const liveSong = cur?.kind === 'live' ? liveInfo.song : ''
  const liveSource = cur?.kind === 'live' ? liveInfo.sourceName : ''
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    if (!cur) {
      ms.metadata = null
      ms.playbackState = 'none'
      return
    }
    const text = lockScreenText(cur, { song: liveSong, sourceName: liveSource }, S.player.liveTitle)
    ms.metadata = new MediaMetadata({
      title: text.title,
      artist: text.artist,
      album: S.appName,
      // square and opaque: iOS fills transparent corners with white on the lock screen
      artwork: [
        { src: '/artwork-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
      ],
    })
    const set = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(
          action,
          fn &&
            ((d) => {
              diagRecord('mediaSession', { action })
              return fn(d)
            }),
        )
      } catch {
        // an action this browser does not know
      }
    }
    const c = () => ctl.current
    set('play', () => c()?.externalPlay(document.visibilityState === 'hidden'))
    set('pause', () => c()?.userPause())
    set('stop', () => c()?.stop())
    if (cur.kind === 'live') {
      // the lock screen buttons switch the song of the radio itself (a station without a playlist answers 409: nothing happens)
      set('previoustrack', () => void post('/app/station/previous').catch(() => {}))
      set('nexttrack', () => void post('/app/station/next').catch(() => {}))
      set('seekto', null)
      set('seekbackward', null)
      set('seekforward', null)
    } else {
      set('previoustrack', null)
      set('nexttrack', null)
      set('seekto', (d) => d.seekTime != null && c()?.seek(d.seekTime))
      set('seekbackward', () => c()?.seek((c()?.getState().position ?? 0) - 10))
      set('seekforward', () => c()?.seek((c()?.getState().position ?? 0) + 10))
    }
  }, [cur, liveSong, liveSource])
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = !state.current ? 'none' : state.playing ? 'playing' : 'paused'
  }, [state.current, state.playing])
  const fileDuration = state.current?.kind === 'live' ? 0 : state.duration
  useEffect(() => {
    if (!('mediaSession' in navigator) || !fileDuration) return
    try {
      navigator.mediaSession.setPositionState({ duration: fileDuration, position: Math.min(state.position, fileDuration), playbackRate: 1 })
    } catch {
      // not supported
    }
  }, [fileDuration, state.position])

  // Space = play / pause (not while typing or on a focused control that uses Space itself)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const c = ctl.current
      if (e.code !== 'Space' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !c?.getState().current || typing(e.target))
        return
      e.preventDefault()
      const s = c.getState()
      if (s.playing || s.loading) s.current?.kind === 'live' ? c.stop() : c.pause()
      else c.resume()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])

  return (
    <Ctx.Provider value={api}>
      {children}
      {/* biome-ignore lint/a11y/useMediaCaption: radio and music, no captions */}
      <audio ref={ref} preload="none" />
      <PlayerBar onLive={onLive} />
    </Ctx.Provider>
  )
}
