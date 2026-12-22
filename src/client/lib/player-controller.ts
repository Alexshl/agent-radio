// The one audio controller of the app: a single audio element, one source at a time. Plain TypeScript (no React, no DOM types beyond the
// small AudioLike surface), so it is tested with a fake element; components read it through useSyncExternalStore (components/Player.tsx).

import { AUTO_RECOVER_MS, parseQuality, QUALITY_KEY, type QualitySetting, recordTrouble, recoverDue } from './stream-quality'

export type SourceKind = 'live' | 'track' | 'voice'

export interface PlayerSource {
  // identity: playing the same key again toggles instead of restarting
  key: string
  kind: SourceKind
  // same-origin URL of the stream / file
  src: string
  // live stream: the light (AAC) variant of the same stream; without it the quality setting has no effect
  srcLo?: string
  title: string
  subtitle?: string
  // the page the source belongs to (shown as the "перейти" link of the bar)
  href?: string
}

export interface PlayerState {
  current: PlayerSource | null
  playing: boolean
  // a source was chosen and has not started yet (or is buffering)
  loading: boolean
  position: number
  // 0 for a live stream
  duration: number
  volume: number
  muted: boolean
  // a live stream dropped and is being re-opened (the user's play intent is kept)
  reconnecting: boolean
  // live stream only: seconds the audio is behind the live edge (buffered end - current time); 0 when unknown
  lag: number
  // the device's quality setting, and the stream a live source is on now (auto: the light one after repeated trouble)
  quality: QualitySetting
  activeQuality: 'high' | 'low'
}

export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(id: unknown): void
  now(): number
}

// pauses before the 1st, 2nd, 3rd reconnect attempt, then every 10 s; given up after 5 minutes
export const RECONNECT_DELAYS_MS = [1000, 2000, 5000]
export const RECONNECT_EVERY_MS = 10_000
export const RECONNECT_GIVE_UP_MS = 5 * 60_000
// an external pause of a live stream (a system interruption, e.g. iOS dictation or a call) is NOT resumed on a timer (that broke
// dictation); returning to the tab resumes it within INTERRUPT_GIVE_UP_MS. INTERRUPT_FIRST_MS / _EVERY_MS are kept for compatibility.
export const INTERRUPT_FIRST_MS = 1500
export const INTERRUPT_EVERY_MS = 3000
export const INTERRUPT_GIVE_UP_MS = 15 * 60_000
// an audioSession statechange this soon after the interruption is its start (dictation beginning), never its end
export const SESSION_START_WINDOW_MS = 2000
// a play command from outside (Media Session) this soon after the system took the audio, on a hidden page, is not obeyed: seen on iOS 7 s
// into an outgoing call, nobody had pressed anything, and the radio played over the ringing tone
export const CALL_GUARD_MS = 15_000
// a 'stalled' event only counts when the stream shows no progress for this long
export const STALL_GRACE_MS = 8000
// "stay at the live edge": every EDGE_CHECK_MS a live stream that is more than EDGE_MAX_LAG_S behind (a backlog kept by the browser or an
// edge proxy after a stall / background suspend) is moved to EDGE_TARGET_S before the end of the buffer, or re-opened when it cannot seek
export const EDGE_CHECK_MS = 2000
export const EDGE_MAX_LAG_S = 6
export const EDGE_TARGET_S = 1.5
// the bar shows the lag only above this
export const LAG_SHOW_S = 3

export interface RangesLike {
  readonly length: number
  end(index: number): number
}

export interface AudioLike {
  src: string
  currentTime: number
  duration: number
  volume: number
  muted: boolean
  readonly paused: boolean
  readonly buffered?: RangesLike
  readonly seekable?: RangesLike
  play(): Promise<void>
  pause(): void
  load(): void
  removeAttribute(name: string): void
  addEventListener(type: string, listener: () => void): void
}

// the page events the controller listens to (document and window); injectable for tests
export interface PageEvents {
  doc: { visibilityState?: string; addEventListener(type: string, listener: () => void): void } | null
  win: { addEventListener(type: string, listener: () => void): void } | null
  // navigator.audioSession (Safari 16.4+): its 'statechange' to 'active' means the system gave the audio back
  session?: { state?: string; addEventListener(type: string, listener: () => void): void } | null
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const VOLUME_KEY = 'ar-player-volume'

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1)

function loadVolume(storage: StorageLike | null): { volume: number; muted: boolean } {
  try {
    const raw = storage?.getItem(VOLUME_KEY)
    if (raw) {
      const j = JSON.parse(raw) as { volume?: unknown; muted?: unknown }
      return { volume: typeof j.volume === 'number' ? clamp01(j.volume) : 1, muted: j.muted === true }
    }
  } catch {
    // unreadable storage: defaults
  }
  return { volume: 1, muted: false }
}

// a fresh URL on every reconnect: no browser or proxy cache can hand back the dead response
export function withCacheBust(src: string, n: number, pid: string | null = null): string {
  const base = withPid(src, pid)
  return `${base}${base.includes('?') ? '&' : '?'}_r=${n}`
}

// The player id of this tab: one random id per tab (sessionStorage), sent as `pid=` on every live-stream request. The front passes it on to
// icecast (User-Agent suffix), so the server counts players, not connections (a Safari tab opens 2 connections per start and reconnects often).
export const PLAYER_ID_KEY = 'ar-player-id'

function loadQuality(storage: StorageLike | null): QualitySetting {
  try {
    return parseQuality(storage?.getItem(QUALITY_KEY))
  } catch {
    return 'auto'
  }
}

export function getPlayerId(storage: StorageLike | null): string {
  try {
    const old = storage?.getItem(PLAYER_ID_KEY)
    if (old && /^[a-z0-9]{6,32}$/.test(old)) return old
  } catch {
    // unreadable storage: a fresh id
  }
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  try {
    storage?.setItem(PLAYER_ID_KEY, id)
  } catch {
    // the id just lives as long as the controller
  }
  return id
}

export function withPid(src: string, pid: string | null): string {
  return pid ? `${src}${src.includes('?') ? '&' : '?'}pid=${pid}` : src
}

export class PlayerController {
  private state: PlayerState
  private listeners = new Set<() => void>()
  // bumped on every start / stop: a late answer of an older play() is ignored
  private token = 0
  private retryTimer: unknown = null
  private stallTimer: unknown = null
  private edgeTimer: unknown = null
  // a playing live stream was paused from outside (OS media keys, headset, browser): the buffered backlog is stale, play must re-open it
  private needFresh = false
  private attempts = 0
  private droppedAt = 0
  // a live stream was paused by the system (not by the user): we keep trying to resume it at the live edge
  private interrupted = false
  private interruptedAt = 0
  private resumeTimer: unknown = null
  // the token of the reopen started by the resume loop (it is in flight while it equals `token`)
  private attemptToken = -1
  private audioSessionSet = false
  // reopen() paused a playing element itself: the next 'pause' event is not an interruption
  private ownPause = false
  // a real 'stalled' event with no progress since (a 'waiting' alone is not one: a call or dictation also causes it)
  private stalledSeen = false
  // auto quality: drops of the live stream (times), the last drop, and the timer that tries the main stream again
  private troubles: number[] = []
  private lastTroubleAt = 0
  private autoLow = false
  private recoverTimer: unknown = null
  onError: ((source: PlayerSource) => void) | null = null
  // diagnostics hook (lib/diag.ts): interrupt() / resumeNow() report here
  onTrace: ((type: string, data?: Record<string, unknown>) => void) | null = null
  // experimental: an audioSession change to 'active' while interrupted resumes the stream at once (off by default)
  resumeOnActive = false

  constructor(
    private audio: AudioLike,
    private storage: StorageLike | null = null,
    private timers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as never), now: () => Date.now() },
    events: PageEvents = {
      doc: typeof document === 'undefined' ? null : document,
      win: typeof window === 'undefined' ? null : window,
      session: (globalThis.navigator as { audioSession?: PageEvents['session'] } | undefined)?.audioSession ?? null,
    },
    // this tab's player id (getPlayerId); null: no pid on the stream URL
    private pid: string | null = null,
  ) {
    const v = loadVolume(storage)
    this.state = {
      current: null,
      playing: false,
      loading: false,
      position: 0,
      duration: 0,
      volume: v.volume,
      muted: v.muted,
      reconnecting: false,
      lag: 0,
      quality: loadQuality(storage),
      activeQuality: 'high',
    }
    audio.volume = v.volume
    audio.muted = v.muted
    const on = (type: string, fn: () => void) => audio.addEventListener(type, fn)
    on('timeupdate', () => this.state.current && this.set({ position: this.audio.currentTime || 0 }))
    const duration = () => {
      const d = this.audio.duration
      if (this.state.current && Number.isFinite(d) && d > 0) this.set({ duration: d })
    }
    on('durationchange', duration)
    on('loadedmetadata', duration)
    on('playing', () => {
      if (!this.state.current) return
      this.clearRetry()
      this.attempts = 0
      this.set({ playing: true, loading: false, reconnecting: false })
      this.watchEdge()
    })
    on('play', () => {
      // our own pause would have been reported before this: load() drops it in real browsers, and a flag left set would swallow the next
      // pause, the one of the system (a phone call), so the radio came back over the ringing tone
      this.ownPause = false
      if (!this.state.current) return
      if (this.needFresh && this.state.current.kind === 'live') return this.reopen()
      if (this.state.reconnecting) return
      this.set({ playing: true })
    })
    on('pause', () => {
      if (this.ownPause) {
        this.ownPause = false
        return
      }
      if (!this.state.current) return
      // our own pause()/stop()/start() already cleared `playing`: only a pause from outside finds a playing live stream
      if (this.state.playing && this.state.current.kind === 'live') {
        this.needFresh = true
        // the stream stalled just before: the server cut it (engine restart) and Safari paused the element at its end. That is a broken
        // connection, not the system taking the audio: reconnect on our own instead of waiting for the user.
        const cut = this.stalledSeen
        this.stalledSeen = false
        if (this.stallTimer) this.timers.clear(this.stallTimer)
        this.stallTimer = null
        if (cut) {
          this.onTrace?.('streamCut')
          this.release()
          return this.dropped()
        }
        return this.interrupt()
      }
      this.set({ playing: false })
    })
    on('waiting', () => {
      if (!this.state.current) return
      this.set({ loading: true })
      // Chrome on a long-running stream: 'waiting' + 'stalled' while the element is still "playing", then it retries the connection on its
      // own with Range requests for minutes (icecast cannot serve them), so the music stops. A live stream waiting too long is re-opened.
      this.armStall()
    })
    on('ended', () => {
      const cur = this.state.current
      if (!cur) return
      // a file stays loaded at its end (can be replayed); a stream that ended was cut by the server: reconnect
      if (cur.kind === 'live') this.dropped()
      else this.set({ playing: false, position: this.state.duration })
    })
    on('error', () => {
      const cur = this.state.current
      if (!cur) return
      if (cur.kind === 'live') return this.dropped()
      this.stop()
      this.onError?.(cur)
    })
    // a stream that stalls and does not recover by itself
    on('stalled', () => {
      this.stalledSeen = true
      this.armStall()
    })
    on('timeupdate', () => {
      this.stalledSeen = false
      if (this.stallTimer) {
        this.timers.clear(this.stallTimer)
        this.stallTimer = null
      }
    })
    // back on screen / focus / network / bfcache restore: an interrupted stream is resumed at once (the system gave the audio back)
    const visible = () => events.doc?.visibilityState !== 'hidden'
    events.doc?.addEventListener('visibilitychange', () => visible() && this.recover())
    events.win?.addEventListener('online', () => (visible() || !this.interrupted) && this.recover())
    events.win?.addEventListener('focus', () => this.resumeNow())
    events.win?.addEventListener('pageshow', () => this.resumeNow())
    const session = events.session
    session?.addEventListener('statechange', () => {
      // iOS Safari fires statechange at the start and at the end of an interruption; `state` may be missing (seen: null) — only
      // 'interrupted' / 'inactive' mean the audio is still taken. The start one arrives right after the interruption (seen: within 10 ms):
      // resuming on it takes the audio back from dictation at once, so statechanges in the first seconds are the start, not the end.
      const st = session.state
      if (!this.resumeOnActive || !this.interrupted || st === 'interrupted' || st === 'inactive') return
      if (this.timers.now() - this.interruptedAt < SESSION_START_WINDOW_MS) return
      this.resumeNow()
    })
  }

  // The pause button of the lock screen / Control Center / headset (Media Session pause and stop actions): always the user's intent,
  // never auto-resumed. A live stream is closed, a file is paused.
  userPause() {
    if (this.state.current?.kind === 'live') this.stop()
    else this.pause()
  }

  // The play action of the Media Session (lock screen, headset, speaker, or the system itself).
  externalPlay(hidden: boolean) {
    if (hidden && this.interrupted && this.timers.now() - this.interruptedAt < CALL_GUARD_MS) {
      this.onTrace?.('playIgnored')
      return
    }
    this.resume()
  }

  // A live stream was paused by the system: keep the source wanted ("reconnecting") and try to resume it.
  private interrupt() {
    if (this.edgeTimer) this.timers.clear(this.edgeTimer)
    this.edgeTimer = null
    this.interrupted = true
    this.onTrace?.('interrupt')
    this.interruptedAt = this.timers.now()
    // shown as paused: nothing resumes by itself while the system holds the audio (iOS dictation breaks if the radio comes back
    // mid-sentence). Play (page, lock screen, headset) or coming back to the tab re-opens it at the live edge.
    this.set({ playing: false, loading: false, reconnecting: false })
    // close the connection now: the old one would otherwise linger for minutes behind the proxies (a "ghost listener"). Safari's own
    // auto-resume finds no source then: resumeNow() (audioSession statechange / focus / visible) or play re-opens it.
    this.release()
  }

  // Drops the stream connection of the audio element (an element that merely paused keeps downloading until its buffer is full).
  private release() {
    this.audio.pause()
    this.audio.removeAttribute('src')
    this.audio.load()
  }

  // a resume attempt was refused (the system still holds the audio): stay paused, the next user signal tries again
  private scheduleResume() {
    if (!this.interrupted) return
    this.set({ playing: false, loading: false, reconnecting: false })
  }

  // one resume attempt of the interruption loop (not while the previous one is still pending)
  private resumeNow() {
    if (!this.interrupted || this.state.current?.kind !== 'live') return
    this.onTrace?.('resumeNow')
    if (this.timers.now() - this.interruptedAt > INTERRUPT_GIVE_UP_MS) {
      // long ago: coming back to the tab does not start the radio by itself any more (play re-opens it fresh)
      this.interrupted = false
      return
    }
    if (this.attemptToken === this.token) return
    if (this.resumeTimer) this.timers.clear(this.resumeTimer)
    this.resumeTimer = null
    this.reopen()
    this.attemptToken = this.token
  }

  private endInterruption() {
    this.interrupted = false
    if (this.resumeTimer) this.timers.clear(this.resumeTimer)
    this.resumeTimer = null
  }

  // Jumps a live stream to its newest audio: the stream is simply opened again (a live mp3 has nothing to seek in).
  goLive() {
    if (this.state.current?.kind !== 'live') return
    this.clearRetry()
    this.reopen()
  }

  private clearRetry() {
    if (this.retryTimer) this.timers.clear(this.retryTimer)
    this.retryTimer = null
    if (this.stallTimer) this.timers.clear(this.stallTimer)
    this.stallTimer = null
    if (this.edgeTimer) this.timers.clear(this.edgeTimer)
    this.edgeTimer = null
    this.endInterruption()
  }

  // A live stream that shows no progress for STALL_GRACE_MS after 'waiting' / 'stalled' (no 'timeupdate' / 'playing' in between) is broken.
  private armStall() {
    if (this.state.current?.kind !== 'live' || this.stallTimer || this.state.reconnecting) return
    this.stallTimer = this.timers.set(() => {
      this.stallTimer = null
      if (this.state.current?.kind !== 'live') return
      if (!this.state.playing || this.state.loading) this.dropped()
    }, STALL_GRACE_MS)
  }

  // seconds the live audio is behind the end of what the browser has downloaded
  private measureLag(): number {
    const b = this.audio.buffered
    if (!b || b.length === 0) return 0
    return Math.max(0, b.end(b.length - 1) - (this.audio.currentTime || 0))
  }

  // the live-edge watcher: runs every EDGE_CHECK_MS while a live stream plays
  private watchEdge() {
    if (this.edgeTimer || this.state.current?.kind !== 'live') return
    const check = () => {
      this.edgeTimer = null
      const cur = this.state.current
      if (cur?.kind !== 'live' || !this.state.playing) return
      const lag = this.measureLag()
      if (Math.abs(lag - this.state.lag) >= 0.5) this.set({ lag })
      if (lag > EDGE_MAX_LAG_S) this.catchUp()
      this.edgeTimer = this.timers.set(check, EDGE_CHECK_MS)
    }
    this.edgeTimer = this.timers.set(check, EDGE_CHECK_MS)
  }

  private catchUp() {
    const b = this.audio.buffered
    const sk = this.audio.seekable
    const target = b && b.length > 0 ? b.end(b.length - 1) - EDGE_TARGET_S : 0
    if (sk && sk.length > 0 && target > 0 && sk.end(sk.length - 1) >= target) {
      this.audio.currentTime = target
      this.set({ lag: EDGE_TARGET_S })
      return
    }
    // cannot seek on this stream: a fresh connection starts at the live edge
    this.clearRetry()
    this.reopen()
  }

  // The live stream broke (server restart, network): keep the source, show "reconnecting" and try again with a growing pause.
  private dropped() {
    const cur = this.state.current
    if (cur?.kind !== 'live' || this.retryTimer || this.interrupted) return
    if (!this.state.reconnecting) {
      this.droppedAt = this.timers.now()
      this.attempts = 0
      this.noteTrouble()
    }
    if (this.timers.now() - this.droppedAt > RECONNECT_GIVE_UP_MS) {
      this.stop()
      this.onError?.(cur)
      return
    }
    const delay = RECONNECT_DELAYS_MS[this.attempts] ?? RECONNECT_EVERY_MS
    this.attempts++
    if (this.edgeTimer) this.timers.clear(this.edgeTimer)
    this.edgeTimer = null
    this.set({ playing: false, loading: true, reconnecting: true })
    this.retryTimer = this.timers.set(() => {
      this.retryTimer = null
      this.reopen()
    }, delay)
  }

  private reopen() {
    const cur = this.state.current
    if (cur?.kind !== 'live') return
    this.settleAuto()
    const token = ++this.token
    this.needFresh = false
    this.set({ lag: 0 })
    // the previous connection is closed first; this pause is our own (not a system interruption)
    if (!this.audio.paused) this.ownPause = true
    this.release()
    this.audio.src = withCacheBust(this.pickSrc(cur), this.timers.now(), this.pid)
    this.audio.load()
    this.audio.play().then(
      () => {
        if (token !== this.token) return
        this.attemptToken = -1
        this.endInterruption()
        this.set({ playing: true, loading: false, reconnecting: false })
      },
      () => {
        if (token !== this.token) return
        this.attemptToken = -1
        // the system may still hold the audio (NotAllowedError / AbortError): an interruption keeps trying
        if (this.interrupted) this.scheduleResume()
        else this.dropped()
      },
    )
  }

  // The tab came back to the foreground (or the network is back): a live stream is ALWAYS re-opened, never resumed from the old buffer
  // (after a background suspend the browser and the edge proxies hold minutes of stale audio).
  recover() {
    const cur = this.state.current
    if (cur?.kind !== 'live') return
    if (this.interrupted) return this.resumeNow()
    if (this.state.playing || this.state.loading || this.state.reconnecting || !this.audio.paused) {
      this.clearRetry()
      this.reopen()
    }
  }

  // ---- stream quality (per device, see lib/stream-quality.ts) ----

  // the URL a live source plays now: the light one when chosen, or when auto went light
  private pickSrc(source: PlayerSource): string {
    const low = this.state.quality === 'low' || (this.state.quality === 'auto' && this.autoLow)
    return low && source.srcLo ? source.srcLo : source.src
  }

  private syncActive() {
    const cur = this.state.current
    const low = !!cur?.srcLo && (this.state.quality === 'low' || (this.state.quality === 'auto' && this.autoLow))
    const activeQuality = low ? 'low' : 'high'
    if (activeQuality !== this.state.activeQuality) this.set({ activeQuality })
  }

  // a drop of the live stream: AUTO_TROUBLE_COUNT of them within AUTO_TROUBLE_WINDOW_MS switch auto to the light stream (the re-open that
  // follows the drop already uses it); a drop while on the light stream only postpones the way back
  private noteTrouble() {
    if (this.state.quality !== 'auto') return
    const now = this.timers.now()
    this.lastTroubleAt = now
    if (this.autoLow) return
    const r = recordTrouble(this.troubles, now)
    this.troubles = r.history
    if (!r.switchLow || !this.state.current?.srcLo) return
    this.autoLow = true
    this.troubles = []
    this.onTrace?.('qualityLow')
    this.syncActive()
    this.armRecover()
  }

  // auto, on the light stream: after a quiet AUTO_RECOVER_MS the main stream is tried again with a normal re-open
  private armRecover() {
    if (this.recoverTimer) this.timers.clear(this.recoverTimer)
    const wait = Math.max(1000, AUTO_RECOVER_MS - (this.timers.now() - this.lastTroubleAt))
    this.recoverTimer = this.timers.set(() => {
      this.recoverTimer = null
      if (!this.autoLow || this.state.quality !== 'auto') return
      if (!recoverDue(this.lastTroubleAt, this.timers.now())) return this.armRecover()
      if (this.state.current?.kind === 'live' && this.state.playing && !this.state.reconnecting) this.reopen()
      else this.settleAuto()
    }, wait)
  }

  // before a (re)start: the light stream of auto is left when it was quiet long enough
  private settleAuto() {
    if (this.autoLow && (this.state.quality !== 'auto' || recoverDue(this.lastTroubleAt, this.timers.now()))) {
      this.autoLow = false
      this.troubles = []
      if (this.recoverTimer) this.timers.clear(this.recoverTimer)
      this.recoverTimer = null
      this.onTrace?.('qualityHigh')
    }
    this.syncActive()
  }

  // the device's choice (auto / high / low); a playing live stream is re-opened on the stream it now needs
  setQuality(quality: QualitySetting) {
    if (quality === this.state.quality) return
    const before = this.state.activeQuality
    this.troubles = []
    this.autoLow = false
    if (this.recoverTimer) this.timers.clear(this.recoverTimer)
    this.recoverTimer = null
    this.set({ quality })
    try {
      this.storage?.setItem(QUALITY_KEY, quality)
    } catch {
      // storage blocked: the choice just is not remembered
    }
    this.syncActive()
    const cur = this.state.current
    if (cur?.kind === 'live' && cur.srcLo && this.state.activeQuality !== before && (this.state.playing || this.state.loading)) {
      this.clearRetry()
      this.reopen()
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getState = () => this.state

  private set(p: Partial<PlayerState>) {
    this.state = { ...this.state, ...p }
    for (const fn of this.listeners) fn()
  }

  isPlaying(key: string): boolean {
    return this.state.current?.key === key && this.state.playing
  }

  // Starts `source`; whatever played before stops. The same source again: resume when paused, pause (a stream: stop) when playing.
  toggle(source: PlayerSource) {
    const cur = this.state.current
    if (cur?.key === source.key) {
      if (this.state.playing || this.state.loading) return cur.kind === 'live' ? this.stop() : this.pause()
      return this.resume()
    }
    this.start(source)
  }

  // Always (re)starts from the beginning.
  start(source: PlayerSource) {
    const token = ++this.token
    this.clearRetry()
    this.audio.pause()
    this.settleAuto()
    this.audio.src = source.kind === 'live' ? withPid(this.pickSrc(source), this.pid) : source.src
    this.needFresh = false
    if (source.kind === 'live') this.openPlaybackSession()
    this.set({ current: source, playing: false, loading: true, position: 0, duration: 0, reconnecting: false, lag: 0 })
    this.syncActive()
    this.audio.play().then(
      () => {
        if (token === this.token) this.set({ playing: true, loading: false })
      },
      () => {
        if (token !== this.token) return
        this.stop()
        this.onError?.(source)
      },
    )
  }

  // iOS Safari 16.4+: a 'playback' session is not muted by the silent switch and is the one that resumes after an interruption
  private openPlaybackSession() {
    if (this.audioSessionSet) return
    this.audioSessionSet = true
    try {
      const session = (globalThis.navigator as { audioSession?: { type: string } } | undefined)?.audioSession
      if (session) session.type = 'playback'
    } catch {
      // not supported
    }
  }

  pause() {
    if (!this.state.current) return
    this.clearRetry()
    // the pending play() is cancelled: its AbortError (and a late success) must not drop, reconnect, toast or start the audio again
    this.token++
    this.audio.pause()
    this.set({ playing: false, loading: false, reconnecting: false })
  }

  resume() {
    const cur = this.state.current
    if (!cur) return
    // a paused live stream resumes at the live edge, not from the old buffer
    if (cur.kind === 'live') {
      this.clearRetry()
      this.set({ loading: true })
      return this.reopen()
    }
    const token = ++this.token
    this.set({ loading: true })
    this.audio.play().then(
      () => {
        if (token === this.token) this.set({ playing: true, loading: false })
      },
      () => {
        if (token !== this.token) return
        this.stop()
        this.onError?.(cur)
      },
    )
  }

  // Stops and closes: nothing is loaded afterwards.
  stop() {
    this.clearRetry()
    this.token++
    this.audio.pause()
    this.audio.removeAttribute('src')
    this.audio.load()
    this.needFresh = false
    if (this.recoverTimer) this.timers.clear(this.recoverTimer)
    this.recoverTimer = null
    this.set({ current: null, playing: false, loading: false, position: 0, duration: 0, reconnecting: false, lag: 0 })
    this.syncActive()
  }

  seek(seconds: number) {
    const cur = this.state.current
    if (!cur || cur.kind === 'live') return
    const max = this.state.duration || Number.POSITIVE_INFINITY
    const t = Math.min(Math.max(0, seconds), max)
    this.audio.currentTime = t
    this.set({ position: t })
  }

  setVolume(v: number) {
    const volume = clamp01(v)
    this.audio.volume = volume
    // dragging the slider up from zero un-mutes
    const muted = volume === 0 ? this.state.muted : false
    this.audio.muted = muted
    this.set({ volume, muted })
    this.persist()
  }

  setMuted(muted: boolean) {
    this.audio.muted = muted
    this.set({ muted })
    this.persist()
  }

  private persist() {
    try {
      this.storage?.setItem(VOLUME_KEY, JSON.stringify({ volume: this.state.volume, muted: this.state.muted }))
    } catch {
      // storage full or blocked: the volume just is not remembered
    }
  }
}
