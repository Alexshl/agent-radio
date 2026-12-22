import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AudioLike,
  EDGE_CHECK_MS,
  INTERRUPT_FIRST_MS,
  INTERRUPT_GIVE_UP_MS,
  RECONNECT_DELAYS_MS,
  SESSION_START_WINDOW_MS,
  LAG_SHOW_S,
  getPlayerId,
  PLAYER_ID_KEY,
  PlayerController,
  type PlayerSource,
  VOLUME_KEY,
} from './player-controller'
import { QUALITY_KEY } from './stream-quality'

class FakeAudio implements AudioLike {
  src = ''
  currentTime = 0
  duration = Number.NaN
  volume = 1
  muted = false
  paused = true
  // end of the downloaded data / of the seekable range, in seconds (null = no range)
  bufferedEnd: number | null = null
  seekableEnd: number | null = null
  get buffered() {
    return { length: this.bufferedEnd === null ? 0 : 1, end: () => this.bufferedEnd ?? 0 }
  }
  get seekable() {
    return { length: this.seekableEnd === null ? 0 : 1, end: () => this.seekableEnd ?? 0 }
  }
  playCalls = 0
  fail = false
  // the next N play() calls reject (an interruption still holds the audio)
  failTimes = 0
  // hold: play() stays pending until settled by hand (a slow load)
  hold = false
  held: { resolve: () => void; reject: (e: unknown) => void }[] = []
  private handlers = new Map<string, (() => void)[]>()
  play() {
    this.playCalls++
    if (this.hold) return new Promise<void>((resolve, reject) => this.held.push({ resolve, reject }))
    if (this.failTimes > 0) {
      this.failTimes--
      return Promise.reject(new DOMException('interrupted', 'NotAllowedError'))
    }
    if (this.fail) return Promise.reject(new Error('NotSupportedError'))
    this.paused = false
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  loads = 0
  load() {
    this.loads++
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  addEventListener(type: string, fn: () => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn])
  }
  emit(type: string) {
    for (const fn of this.handlers.get(type) ?? []) fn()
  }
}

const track = (id: string): PlayerSource => ({
  key: `track:${id}`,
  kind: 'track',
  src: `/t/${id}`,
  title: `Track ${id}`,
  subtitle: 'Artist',
})
const live: PlayerSource = { key: 'live', kind: 'live', src: '/stream/x.mp3', title: 'Live' }
const tick = () => new Promise((r) => setTimeout(r, 0))

function make(stored?: string) {
  const audio = new FakeAudio()
  const store = new Map<string, string>(stored ? [[VOLUME_KEY, stored]] : [])
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
  return { audio, store, ctl: new PlayerController(audio, storage) }
}

describe('PlayerController', () => {
  describe('pause() cancels a pending play()', () => {
    const abort = () => new DOMException('The play() request was interrupted by a call to pause()', 'AbortError')

    it('a file: the AbortError after pause() is not an error and does not close the bar', async () => {
      const { ctl, audio } = make()
      const onError = vi.fn()
      ctl.onError = onError
      audio.hold = true
      ctl.start(track('1'))
      ctl.pause()
      audio.held[0]?.reject(abort())
      await tick()
      expect(onError).not.toHaveBeenCalled()
      expect(ctl.getState()).toMatchObject({ current: { key: 'track:1' }, playing: false, loading: false })
    })

    it('a play() that succeeds late does not start the paused audio again', async () => {
      const { ctl, audio } = make()
      audio.hold = true
      ctl.start(track('1'))
      ctl.pause()
      audio.held[0]?.resolve()
      await tick()
      expect(ctl.getState()).toMatchObject({ playing: false, loading: false })
    })

    it('a live stream being (re)opened: the AbortError does not reconnect or report an error', async () => {
      const { ctl, audio } = make()
      const onError = vi.fn()
      ctl.onError = onError
      audio.hold = true
      ctl.start(live)
      ctl.recover()
      ctl.pause()
      for (const h of audio.held) h.reject(abort())
      await tick()
      expect(onError).not.toHaveBeenCalled()
      expect(ctl.getState()).toMatchObject({ playing: false, loading: false, reconnecting: false })
      expect(audio.playCalls).toBe(2)
    })
  })

  it('starts a source and reports it as playing', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    expect(ctl.getState()).toMatchObject({ current: { key: 'track:1' }, loading: true })
    await tick()
    expect(audio.src).toBe('/t/1')
    expect(ctl.getState()).toMatchObject({ playing: true, loading: false })
    expect(ctl.isPlaying('track:1')).toBe(true)
    expect(ctl.isPlaying('track:2')).toBe(false)
  })

  it('starting another source stops the previous one (one source at a time)', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    await tick()
    ctl.toggle(live)
    await tick()
    expect(audio.src).toBe('/stream/x.mp3')
    expect(ctl.getState().current?.key).toBe('live')
    expect(ctl.isPlaying('track:1')).toBe(false)
    ctl.toggle(track('2'))
    await tick()
    expect(audio.src).toBe('/t/2')
    expect(ctl.isPlaying('live')).toBe(false)
    expect(ctl.isPlaying('track:2')).toBe(true)
  })

  it('the same file again pauses, then resumes; a live stream is stopped instead', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    await tick()
    ctl.toggle(track('1'))
    expect(audio.paused).toBe(true)
    expect(ctl.getState()).toMatchObject({ playing: false, current: { key: 'track:1' } })
    ctl.toggle(track('1'))
    await tick()
    expect(ctl.getState().playing).toBe(true)
    expect(audio.src).toBe('/t/1')

    ctl.toggle(live)
    await tick()
    ctl.toggle(live)
    expect(ctl.getState().current).toBeNull()
  })

  it('stop clears the state and the source', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    await tick()
    audio.currentTime = 12
    audio.duration = 200
    audio.emit('durationchange')
    audio.emit('timeupdate')
    expect(ctl.getState()).toMatchObject({ position: 12, duration: 200 })
    ctl.stop()
    expect(ctl.getState()).toMatchObject({ current: null, playing: false, loading: false, position: 0, duration: 0 })
    expect(audio.src).toBe('')
    expect(audio.paused).toBe(true)
  })

  it('a late answer of a replaced play() does not revive the old source', async () => {
    const { ctl } = make()
    ctl.toggle(track('1'))
    ctl.stop()
    await tick()
    expect(ctl.getState()).toMatchObject({ current: null, playing: false })
  })

  it('a refused play() (autoplay, bad file) closes the bar and reports the error', async () => {
    const { ctl, audio } = make()
    const onError = vi.fn()
    ctl.onError = onError
    audio.fail = true
    ctl.toggle(track('1'))
    await tick()
    expect(ctl.getState().current).toBeNull()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ key: 'track:1' }))
    audio.fail = false
    audio.emit('error')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('a media error while playing stops it', async () => {
    const { ctl, audio } = make()
    const onError = vi.fn()
    ctl.onError = onError
    ctl.toggle(track('1'))
    await tick()
    audio.emit('error')
    expect(ctl.getState().current).toBeNull()
    expect(onError).toHaveBeenCalledOnce()
  })

  it('a finished file stays loaded (replayable)', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    await tick()
    audio.duration = 90
    audio.emit('durationchange')
    audio.emit('ended')
    expect(ctl.getState()).toMatchObject({ playing: false, position: 90, current: { key: 'track:1' } })
  })

  describe('live stream reconnect', () => {
    function makeTimed() {
      const audio = new FakeAudio()
      let now = 0
      const queue: { at: number; fn: () => void; id: number }[] = []
      let seq = 0
      const timers = {
        set: (fn: () => void, ms: number) => {
          queue.push({ at: now + ms, fn, id: ++seq })
          return seq
        },
        clear: (id: unknown) => {
          const i = queue.findIndex((q) => q.id === id)
          if (i >= 0) queue.splice(i, 1)
        },
        now: () => now,
      }
      // runs the next timer, returns the wait before it
      const next = () => {
        queue.sort((a, b) => a.at - b.at)
        const q = queue.shift()
        if (!q) return null
        const waited = q.at - now
        now = q.at
        q.fn()
        return waited
      }
      return {
        audio,
        ctl: new PlayerController(audio, null, timers),
        next,
        pending: () => queue.length,
      }
    }

    it('keeps the stream, shows "reconnecting" and retries after 1 s, 2 s, 5 s, then every 10 s', async () => {
      const { ctl, audio, next } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('playing')
      audio.fail = true
      audio.emit('error')
      expect(ctl.getState()).toMatchObject({ current: { key: 'live' }, reconnecting: true, loading: true, playing: false })
      const waits: (number | null)[] = []
      for (let i = 0; i < 5; i++) {
        waits.push(next())
        await tick()
      }
      expect(waits).toEqual([1000, 2000, 5000, 10_000, 10_000])
      expect(ctl.getState().reconnecting).toBe(true)
      // the server is back
      audio.fail = false
      next()
      await tick()
      expect(ctl.getState()).toMatchObject({ playing: true, reconnecting: false, loading: false })
      expect(audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
    })

    it('every reconnect uses a fresh URL and keeps an existing query', async () => {
      const { ctl, audio, next } = makeTimed()
      ctl.toggle({ ...live, src: '/stream/x.mp3?k=tok' })
      await tick()
      audio.fail = true
      audio.emit('error')
      next()
      await tick()
      const a = audio.src
      next()
      await tick()
      expect(a).toMatch(/^\/stream\/x\.mp3\?k=tok&_r=\d+$/)
      expect(audio.src).not.toBe(a)
    })

    it('a stream cut by the server (ended) reconnects too', async () => {
      const { ctl, audio, next } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('ended')
      expect(ctl.getState().reconnecting).toBe(true)
      const calls = audio.playCalls
      next()
      await tick()
      expect(audio.playCalls).toBe(calls + 1)
      expect(ctl.getState()).toMatchObject({ playing: true, reconnecting: false })
    })

    it('gives up after about 5 minutes and reports the error', async () => {
      const { ctl, audio, next } = makeTimed()
      const onError = vi.fn()
      ctl.onError = onError
      ctl.toggle(live)
      await tick()
      audio.fail = true
      audio.emit('error')
      for (let i = 0; i < 40 && ctl.getState().current; i++) {
        next()
        await tick()
      }
      expect(ctl.getState().current).toBeNull()
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('stop and pause cancel the retries (the user intent wins)', async () => {
      const { ctl, audio, next, pending } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('error')
      expect(pending()).toBe(1)
      ctl.stop()
      expect(pending()).toBe(0)
      expect(next()).toBeNull()
      expect(ctl.getState()).toMatchObject({ current: null, reconnecting: false })
    })

    it('recover() (tab back in the foreground) re-opens at once instead of waiting', async () => {
      const { ctl, audio, pending } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('error')
      const calls = audio.playCalls
      ctl.recover()
      await tick()
      expect(audio.playCalls).toBe(calls + 1)
      expect(pending()).toBe(0)
      expect(ctl.getState()).toMatchObject({ playing: true, reconnecting: false })
    })

    it('a stall only counts when it lasts; a file error still stops', async () => {
      const { ctl, audio, next } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('stalled')
      audio.emit('timeupdate')
      expect(next()).toBeNull()
      expect(ctl.getState().reconnecting).toBe(false)
      // a stream that never got going (play() still pending) and stalls
      const t = makeTimed()
      t.ctl.toggle(live)
      t.audio.emit('stalled')
      expect(t.next()).toBe(8000)
      expect(t.ctl.getState().reconnecting).toBe(true)
    })

    it('a playing live stream stuck in waiting (Chrome retrying by itself) is re-opened; a short wait is not', async () => {
      const { ctl, audio, next } = makeTimed()
      ctl.toggle(live)
      await tick()
      audio.emit('playing')
      expect(ctl.getState()).toMatchObject({ playing: true, loading: false })
      // runs timers for about `ms` of fake time (the live-edge watcher ticks every 2 s)
      const runFor = (ms: number) => {
        let t = 0
        while (t < ms) {
          const d = next()
          if (d === null) break
          t += d
        }
      }
      // short buffering: progress resumes before the grace ends
      audio.emit('waiting')
      runFor(4000)
      audio.emit('timeupdate')
      audio.emit('playing')
      runFor(10_000)
      expect(ctl.getState().reconnecting).toBe(false)
      // stuck: 'waiting' + 'stalled' while the element still counts as playing
      audio.emit('waiting')
      audio.emit('stalled')
      runFor(6000)
      expect(ctl.getState().reconnecting).toBe(false)
      runFor(2000)
      expect(ctl.getState().reconnecting).toBe(true)
    })
  })

  it('seeks files only, within the duration', async () => {
    const { ctl, audio } = make()
    ctl.toggle(track('1'))
    await tick()
    audio.duration = 100
    audio.emit('durationchange')
    ctl.seek(40)
    expect(audio.currentTime).toBe(40)
    ctl.seek(500)
    expect(audio.currentTime).toBe(100)
    ctl.seek(-5)
    expect(audio.currentTime).toBe(0)
    ctl.toggle(live)
    await tick()
    audio.currentTime = 3
    ctl.seek(50)
    expect(audio.currentTime).toBe(3)
  })

  it('keeps the volume in storage and restores it, but never resumes by itself', async () => {
    const { ctl, audio, store } = make()
    ctl.setVolume(0.4)
    ctl.setMuted(true)
    expect(JSON.parse(store.get(VOLUME_KEY) ?? '{}')).toEqual({ volume: 0.4, muted: true })
    const again = make(store.get(VOLUME_KEY))
    expect(again.audio.volume).toBe(0.4)
    expect(again.audio.muted).toBe(true)
    expect(again.ctl.getState()).toMatchObject({ current: null, playing: false, volume: 0.4, muted: true })
    expect(again.audio.playCalls).toBe(0)
    // moving the slider un-mutes
    again.ctl.setVolume(0.7)
    expect(again.ctl.getState().muted).toBe(false)
    expect(audio.volume).toBe(0.4)
  })

  it('survives broken storage', () => {
    const audio = new FakeAudio()
    const ctl = new PlayerController(audio, {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    })
    ctl.setVolume(0.2)
    expect(ctl.getState().volume).toBe(0.2)
  })

  it('notifies subscribers of changes', async () => {
    const { ctl } = make()
    const fn = vi.fn()
    const off = ctl.subscribe(fn)
    ctl.toggle(track('1'))
    await tick()
    expect(fn).toHaveBeenCalled()
    off()
    fn.mockClear()
    ctl.stop()
    expect(fn).not.toHaveBeenCalled()
  })

  it('goLive re-opens a live stream on a fresh connection and clears the lag', async () => {
    const { ctl, audio } = make()
    ctl.start(live)
    await tick()
    audio.bufferedEnd = 22.4
    ctl.goLive()
    await tick()
    expect(ctl.getState().lag).toBe(0)
    expect(audio.src).toMatch(/^\/stream\/x\.mp3\?_r=/)
    expect(ctl.getState()).toMatchObject({ current: { key: 'live' }, playing: true })
  })

  it('goLive does nothing for a file', async () => {
    const { ctl, audio } = make()
    ctl.start(track('1'))
    await tick()
    ctl.goLive()
    expect(audio.src).toBe('/t/1')
  })
})

describe('PlayerController live edge', () => {
  function makeEdge() {
    const audio = new FakeAudio()
    let now = 1000
    const queue: { at: number; fn: () => void; id: number }[] = []
    let n = 0
    const timers = {
      set: (fn: () => void, ms: number) => {
        const id = ++n
        queue.push({ at: now + ms, fn, id })
        return id
      },
      clear: (id: unknown) => {
        const i = queue.findIndex((q) => q.id === id)
        if (i >= 0) queue.splice(i, 1)
      },
      now: () => now,
    }
    // advances the clock and runs what is due
    const advance = (ms: number) => {
      const end = now + ms
      for (;;) {
        queue.sort((a, b) => a.at - b.at)
        const q = queue[0]
        if (!q || q.at > end) break
        queue.shift()
        now = q.at
        q.fn()
      }
      now = end
    }
    return { audio, ctl: new PlayerController(audio, null, timers), advance, pending: () => queue.length }
  }

  async function playing() {
    const t = makeEdge()
    t.ctl.toggle(live)
    await tick()
    t.audio.emit('playing')
    return t
  }

  it('does nothing while the lag is small, and shows it only above the threshold', async () => {
    const { ctl, audio, advance } = await playing()
    audio.currentTime = 10
    audio.bufferedEnd = 12
    advance(EDGE_CHECK_MS)
    expect(ctl.getState().lag).toBeCloseTo(2)
    expect(audio.src).toBe('/stream/x.mp3')
    audio.bufferedEnd = 14
    advance(EDGE_CHECK_MS)
    expect(ctl.getState().lag).toBeCloseTo(4)
    expect(ctl.getState().lag).toBeGreaterThan(LAG_SHOW_S)
    expect(audio.currentTime).toBe(10) // 4 s is below the 6 s limit: no jump
  })

  it('jumps to 1.5 s before the end of the buffer when more than 6 s behind (seekable stream)', async () => {
    const { ctl, audio, advance } = await playing()
    audio.currentTime = 10
    audio.bufferedEnd = 40
    audio.seekableEnd = 40
    advance(EDGE_CHECK_MS)
    expect(audio.currentTime).toBeCloseTo(38.5)
    expect(ctl.getState().lag).toBeCloseTo(1.5)
    expect(audio.src).toBe('/stream/x.mp3')
  })

  it('re-opens with a fresh URL when it cannot seek', async () => {
    const { ctl, audio, advance } = await playing()
    audio.currentTime = 10
    audio.bufferedEnd = 40
    audio.seekableEnd = null
    const calls = audio.playCalls
    advance(EDGE_CHECK_MS)
    await tick()
    expect(audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
    expect(audio.playCalls).toBe(calls + 1)
    expect(ctl.getState().lag).toBe(0)
  })

  it('keeps checking every 2 s while playing and stops with the stream', async () => {
    const { ctl, audio, advance, pending } = await playing()
    audio.currentTime = 1
    audio.bufferedEnd = 2
    advance(EDGE_CHECK_MS * 3)
    expect(pending()).toBe(1)
    ctl.stop()
    expect(pending()).toBe(0)
  })

  it('is not used for files', async () => {
    const t = makeEdge()
    t.ctl.toggle(track('1'))
    await tick()
    t.audio.emit('playing')
    expect(t.pending()).toBe(0)
  })

  it('play after a pause from outside re-opens the stream fresh instead of resuming the buffer', async () => {
    const { ctl, audio } = await playing()
    audio.emit('pause') // OS media key / headset
    expect(ctl.getState().playing).toBe(false)
    const calls = audio.playCalls
    audio.emit('play')
    await tick()
    expect(audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
    expect(audio.playCalls).toBe(calls + 1)
  })

  it('resume() of a live stream re-opens it fresh', async () => {
    const { ctl, audio } = await playing()
    audio.emit('pause')
    ctl.resume()
    await tick()
    expect(audio.src).toMatch(/_r=\d+$/)
    expect(ctl.getState()).toMatchObject({ playing: true, loading: false })
  })

  it('recover() always re-opens a playing live stream (never keeps the old buffer)', async () => {
    const { ctl, audio } = await playing()
    audio.paused = false
    const calls = audio.playCalls
    ctl.recover()
    await tick()
    expect(audio.src).toMatch(/_r=\d+$/)
    expect(audio.playCalls).toBe(calls + 1)
  })

  it('recover() leaves a stream the user stopped alone', async () => {
    const { ctl, audio } = await playing()
    ctl.stop()
    const calls = audio.playCalls
    ctl.recover()
    expect(audio.playCalls).toBe(calls)
  })

  it('our own stop / switch does not count as a pause from outside', async () => {
    const { ctl, audio } = await playing()
    ctl.stop()
    audio.emit('pause')
    ctl.toggle(live)
    await tick()
    const calls = audio.playCalls
    audio.emit('play')
    expect(audio.playCalls).toBe(calls)
    expect(audio.src).toBe('/stream/x.mp3')
  })

  describe('auto-resume after a system interruption', () => {
    class FakePage {
      private handlers = new Map<string, (() => void)[]>()
      visibilityState = 'visible'
      addEventListener(type: string, fn: () => void) {
        this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn])
      }
      emit(type: string) {
        for (const fn of this.handlers.get(type) ?? []) fn()
      }
    }

    function makeInterruptible() {
      vi.useFakeTimers()
      vi.setSystemTime(1_000_000)
      const audio = new FakeAudio()
      const doc = new FakePage()
      const win = new FakePage()
      const timers = {
        set: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clear: (id: unknown) => clearTimeout(id as never),
        now: () => Date.now(),
      }
      const session = new FakePage() as FakePage & { state: string }
      session.state = 'active'
      const ctl = new PlayerController(audio, null, timers, { doc, win, session })
      return { audio, doc, win, session, ctl }
    }

    async function startLive(src: PlayerSource = live) {
      const t = makeInterruptible()
      t.ctl.toggle(src)
      await vi.advanceTimersByTimeAsync(0)
      t.audio.emit('playing')
      return t
    }

    const interrupt = (audio: FakeAudio) => {
      audio.paused = true
      audio.emit('pause')
    }

    afterEach(() => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    it('an external pause of live waits (shown paused) and never resumes on a timer; play re-opens at the live edge', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      expect(ctl.getState()).toMatchObject({ current: { key: 'live' }, playing: false, reconnecting: false, loading: false })
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(audio.playCalls).toBe(calls)
      ctl.resume()
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls + 1)
      expect(audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
      expect(ctl.getState()).toMatchObject({ playing: true, reconnecting: false })
    })
    it('audioSession active resumes an interrupted stream only when resumeOnActive is set', async () => {
      const { ctl, audio, session } = await startLive()
      const trace: string[] = []
      ctl.onTrace = (type) => trace.push(type)
      interrupt(audio)
      expect(trace).toEqual(['interrupt'])
      session.state = 'interrupted'
      session.emit('statechange')
      session.state = 'active'
      session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(trace).toEqual(['interrupt'])
      expect(ctl.getState().playing).toBe(false)

      ctl.resumeOnActive = true
      session.state = 'interrupted'
      session.emit('statechange')
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls)
      await vi.advanceTimersByTimeAsync(SESSION_START_WINDOW_MS)
      session.state = 'active'
      session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(trace).toEqual(['interrupt', 'resumeNow'])
      expect(audio.playCalls).toBe(calls + 1)
      expect(ctl.getState().playing).toBe(true)
    })
    it('iOS Safari: a statechange without a state (null) at the end of the interruption resumes', async () => {
      const { ctl, audio, session } = await startLive()
      ctl.resumeOnActive = true
      ;(session as { state?: string | null }).state = null
      interrupt(audio)
      const calls = audio.playCalls
      // the start of the interruption (dictation beginning): ignored, the microphone keeps the audio
      session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls)
      expect(ctl.getState().playing).toBe(false)
      await vi.advanceTimersByTimeAsync(SESSION_START_WINDOW_MS)
      // the end of it
      session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls + 1)
      expect(ctl.getState().playing).toBe(true)
    })
    it('audioSession active does nothing when the stream is not interrupted', async () => {
      const { ctl, audio, session } = await startLive()
      ctl.resumeOnActive = true
      const calls = audio.playCalls
      session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls)
    })
    it('an interruption releases the connection: the src is removed and the element reloaded', async () => {
      const { ctl, audio } = await startLive()
      const loads = audio.loads
      interrupt(audio)
      expect(audio.src).toBe('')
      expect(audio.loads).toBe(loads + 1)
      expect(ctl.getState()).toMatchObject({ current: { key: 'live' }, playing: false })
    })
    it('a pause right after a stall is a cut stream (engine restart): it reconnects by itself', async () => {
      const { ctl, audio } = await startLive()
      const trace: string[] = []
      ctl.onTrace = (type) => trace.push(type)
      audio.emit('stalled')
      interrupt(audio)
      expect(trace).toEqual(['streamCut'])
      expect(ctl.getState()).toMatchObject({ reconnecting: true })
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0] ?? 1000)
      expect(audio.playCalls).toBe(calls + 1)
      expect(audio.src).toMatch(/_r=\d+$/)
    })
    it('a re-open whose own pause event never came (load() drops it) does not swallow the next system pause (a call)', async () => {
      const { ctl, audio } = await startLive()
      ctl.recover()
      await vi.advanceTimersByTimeAsync(0)
      audio.emit('play')
      audio.emit('playing')
      const calls = audio.playCalls
      interrupt(audio)
      expect(ctl.getState().playing).toBe(false)
      expect(audio.src).toBe('')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(audio.playCalls).toBe(calls)
    })
    it('an outside play command right after the system took the audio is ignored on a hidden page only, and for 15 s', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(7_500)
      ctl.externalPlay(true)
      expect(audio.playCalls).toBe(calls)
      ctl.externalPlay(false)
      expect(audio.playCalls).toBe(calls + 1)
      await vi.advanceTimersByTimeAsync(0)
      interrupt(audio)
      const again = audio.playCalls
      await vi.advanceTimersByTimeAsync(15_000)
      ctl.externalPlay(true)
      expect(audio.playCalls).toBe(again + 1)
    })
    it('a pause after a mere wait for data is an interruption, not a cut stream', async () => {
      const { ctl, audio } = await startLive()
      const trace: string[] = []
      ctl.onTrace = (type) => trace.push(type)
      audio.emit('waiting')
      interrupt(audio)
      expect(trace).toEqual(['interrupt'])
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(20_000)
      expect(audio.playCalls).toBe(calls)
    })
    it('a pause without a stall before it is still an interruption (dictation): no reconnect', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(10_000)
      expect(audio.playCalls).toBe(calls)
      expect(ctl.getState()).toMatchObject({ playing: false })
    })
    it('after the release every resume path re-opens a fresh stream', async () => {
      // Safari's own auto-play finds no src: only our paths resume
      const a = await startLive()
      a.ctl.resumeOnActive = true
      interrupt(a.audio)
      await vi.advanceTimersByTimeAsync(SESSION_START_WINDOW_MS)
      a.session.state = 'active'
      a.session.emit('statechange')
      await vi.advanceTimersByTimeAsync(0)
      expect(a.audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
      expect(a.ctl.getState().playing).toBe(true)

      const b = await startLive()
      interrupt(b.audio)
      b.win.emit('focus')
      await vi.advanceTimersByTimeAsync(0)
      expect(b.audio.src).toMatch(/_r=\d+$/)
      expect(b.ctl.getState().playing).toBe(true)

      const c = await startLive()
      interrupt(c.audio)
      c.ctl.resume() // Media Session play
      await vi.advanceTimersByTimeAsync(0)
      expect(c.audio.src).toMatch(/_r=\d+$/)
      expect(c.ctl.getState().playing).toBe(true)

      const d = await startLive()
      interrupt(d.audio)
      d.ctl.goLive()
      await vi.advanceTimersByTimeAsync(0)
      expect(d.audio.src).toMatch(/_r=\d+$/)
      expect(d.ctl.getState().playing).toBe(true)
    })
    it('re-opening a playing stream releases the old connection and its own pause is not an interruption', async () => {
      const { ctl, audio } = await startLive()
      const loads = audio.loads
      ctl.goLive()
      audio.emit('pause') // the pause the browser reports for our own release
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.loads).toBe(loads + 2) // release + the new src
      expect(ctl.getState()).toMatchObject({ playing: true })
      // a real external pause afterwards is still recognised
      audio.paused = true
      audio.emit('pause')
      expect(ctl.getState().playing).toBe(false)
      expect(audio.src).toBe('')
    })
    it('a refused resume stays paused and does not retry on its own', async () => {
      const { ctl, win, audio } = await startLive()
      interrupt(audio)
      audio.failTimes = 1
      const calls = audio.playCalls
      win.emit('focus')
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls + 1)
      expect(ctl.getState()).toMatchObject({ playing: false, reconnecting: false })
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(audio.playCalls).toBe(calls + 1)
      win.emit('focus')
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.playCalls).toBe(calls + 2)
      expect(ctl.getState().playing).toBe(true)
    })
    it('a user pause (stop) does not auto-resume', async () => {
      const { ctl, audio } = await startLive()
      ctl.stop()
      interrupt(audio)
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(60_000)
      expect(audio.playCalls).toBe(calls)
      expect(ctl.getState().current).toBeNull()
    })

    it('a Media Session pause does not auto-resume, also when it arrives after the pause event', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      ctl.userPause()
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(60_000)
      expect(audio.playCalls).toBe(calls)
      expect(ctl.getState()).toMatchObject({ reconnecting: false, playing: false })

      const b = await startLive()
      b.ctl.userPause()
      interrupt(b.audio)
      const c = b.audio.playCalls
      await vi.advanceTimersByTimeAsync(60_000)
      expect(b.audio.playCalls).toBe(c)
    })

    it('a user stop while the loop runs cancels it', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      audio.failTimes = 5
      await vi.advanceTimersByTimeAsync(INTERRUPT_FIRST_MS)
      const calls = audio.playCalls
      ctl.stop()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(audio.playCalls).toBe(calls)
    })

    it('a file source is never auto-resumed', async () => {
      const { ctl, audio } = makeInterruptible()
      ctl.toggle(track('1'))
      await vi.advanceTimersByTimeAsync(0)
      audio.emit('playing')
      interrupt(audio)
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(60_000)
      expect(audio.playCalls).toBe(calls)
      expect(ctl.getState()).toMatchObject({ playing: false, reconnecting: false })
    })

    it('gives up after 15 minutes: a normal paused state, play re-opens fresh', async () => {
      const { ctl, audio } = await startLive()
      interrupt(audio)
      audio.failTimes = 1_000_000
      await vi.advanceTimersByTimeAsync(INTERRUPT_GIVE_UP_MS + 10_000)
      expect(ctl.getState()).toMatchObject({ current: { key: 'live' }, playing: false, loading: false, reconnecting: false })
      const calls = audio.playCalls
      await vi.advanceTimersByTimeAsync(60_000)
      expect(audio.playCalls).toBe(calls)
      audio.failTimes = 0
      ctl.resume()
      await vi.advanceTimersByTimeAsync(0)
      expect(audio.src).toMatch(/_r=\d+$/)
      expect(ctl.getState().playing).toBe(true)
    })

    it('visibilitychange to visible, focus, online and pageshow try at once; hidden does not', async () => {
      for (const [target, type] of [
        ['doc', 'visibilitychange'],
        ['win', 'focus'],
        ['win', 'online'],
        ['win', 'pageshow'],
      ] as const) {
        const t = await startLive()
        interrupt(t.audio)
        t.audio.failTimes = 1
        const calls = t.audio.playCalls
        if (target === 'doc') {
          t.doc.visibilityState = 'hidden'
          t.doc.emit(type)
          expect(t.audio.playCalls).toBe(calls)
          t.doc.visibilityState = 'visible'
        }
        t[target].emit(type)
        expect(t.audio.playCalls).toBe(calls + 1)
        // the attempt is still pending: a second event does not pile up another one
        t[target].emit(type)
        expect(t.audio.playCalls).toBe(calls + 1)
        await vi.advanceTimersByTimeAsync(0)
        // refused once: stays paused until the next signal
        expect(t.ctl.getState().playing).toBe(false)
        t[target].emit(type)
        await vi.advanceTimersByTimeAsync(0)
        expect(t.ctl.getState().playing).toBe(true)
        t.ctl.stop()
      }
    })

    it('sets the playback audio session once, only for live', async () => {
      const session = { type: 'auto' }
      vi.stubGlobal('navigator', { audioSession: session })
      const { ctl } = makeInterruptible()
      ctl.toggle(track('1'))
      expect(session.type).toBe('auto')
      ctl.toggle(live)
      expect(session.type).toBe('playback')
    })

    it('survives a missing or throwing navigator.audioSession', async () => {
      vi.stubGlobal('navigator', {
        get audioSession() {
          throw new Error('nope')
        },
      })
      const { ctl } = makeInterruptible()
      expect(() => ctl.toggle(live)).not.toThrow()
    })
  })
})

describe('player id', () => {
  const mem = () => {
    const m = new Map<string, string>()
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
  }
  it('getPlayerId is random, kept in storage and reused', () => {
    const st = mem()
    const a = getPlayerId(st)
    expect(a).toMatch(/^[a-f0-9]{16}$/)
    expect(st.m.get(PLAYER_ID_KEY)).toBe(a)
    expect(getPlayerId(st)).toBe(a)
    expect(getPlayerId(mem())).not.toBe(a)
  })
  it('the live stream URL carries pid next to the cache-bust, a file does not', async () => {
    const audio = new FakeAudio()
    const ctl = new PlayerController(audio, null, undefined, undefined, 'abc123def456')
    ctl.toggle(live)
    await tick()
    expect(audio.src).toBe('/stream/x.mp3?pid=abc123def456')
    ctl.goLive()
    await tick()
    expect(audio.src).toMatch(/^\/stream\/x\.mp3\?pid=abc123def456&_r=\d+$/)
    ctl.toggle(track('1'))
    await tick()
    expect(audio.src).toBe('/t/1')
    ctl.toggle({ ...live, src: '/stream/x.mp3?k=tok' })
    await tick()
    expect(audio.src).toBe('/stream/x.mp3?k=tok&pid=abc123def456')
  })
})

describe('stream quality (per device)', () => {
  const liveQ: PlayerSource = { ...live, srcLo: '/stream/x-lo.aac' }

  function makeQ(stored?: string) {
    const audio = new FakeAudio()
    let now = 0
    const queue: { at: number; fn: () => void; id: number }[] = []
    let seq = 0
    const timers = {
      set: (fn: () => void, ms: number) => {
        queue.push({ at: now + ms, fn, id: ++seq })
        return seq
      },
      clear: (id: unknown) => {
        const i = queue.findIndex((q) => q.id === id)
        if (i >= 0) queue.splice(i, 1)
      },
      now: () => now,
    }
    const advance = async (ms: number) => {
      const end = now + ms
      for (;;) {
        queue.sort((a, b) => a.at - b.at)
        const q = queue[0]
        if (!q || q.at > end) break
        queue.shift()
        now = q.at
        q.fn()
        await tick()
      }
      now = end
    }
    const store = new Map<string, string>(stored ? [[QUALITY_KEY, stored]] : [])
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
    return { audio, store, advance, ctl: new PlayerController(audio, storage, timers) }
  }

  // the stream breaks once (an 'error' event); the controller re-opens it after the pause
  const drop = async (m: ReturnType<typeof makeQ>) => {
    m.audio.emit('error')
    await m.advance(1000)
    m.audio.emit('playing')
  }

  it('defaults to auto on the main stream; the choice is remembered', async () => {
    const m = makeQ()
    expect(m.ctl.getState()).toMatchObject({ quality: 'auto', activeQuality: 'high' })
    m.ctl.toggle(liveQ)
    await tick()
    expect(m.audio.src).toBe('/stream/x.mp3')
    m.ctl.setQuality('low')
    expect(m.store.get(QUALITY_KEY)).toBe('low')
    await tick()
    expect(m.audio.src).toMatch(/^\/stream\/x-lo\.aac\?_r=\d+$/)
    expect(m.ctl.getState().activeQuality).toBe('low')
    expect(makeQ('low').ctl.getState().quality).toBe('low')
    expect(makeQ('junk').ctl.getState().quality).toBe('auto')
  })

  it('a blocked storage does not break the choice', () => {
    const audio = new FakeAudio()
    const bad = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    const ctl = new PlayerController(audio, bad)
    expect(ctl.getState().quality).toBe('auto')
    ctl.setQuality('high')
    expect(ctl.getState().quality).toBe('high')
  })

  it('high stays on the main stream, low starts on the light one; a source without a light variant is unaffected', async () => {
    const m = makeQ('low')
    m.ctl.toggle(liveQ)
    await tick()
    expect(m.audio.src).toBe('/stream/x-lo.aac')
    m.ctl.toggle(liveQ)
    m.ctl.toggle(live)
    await tick()
    expect(m.audio.src).toBe('/stream/x.mp3')
    expect(m.ctl.getState().activeQuality).toBe('high')
  })

  it('auto: one drop stays high, a second drop within 60 s goes light', async () => {
    const m = makeQ()
    m.ctl.toggle(liveQ)
    await tick()
    m.audio.emit('playing')
    await drop(m)
    expect(m.audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
    expect(m.ctl.getState().activeQuality).toBe('high')
    await m.advance(30_000)
    await drop(m)
    expect(m.audio.src).toMatch(/^\/stream\/x-lo\.aac\?_r=\d+$/)
    expect(m.ctl.getState()).toMatchObject({ quality: 'auto', activeQuality: 'low' })
  })

  it('auto: drops more than 60 s apart do not switch', async () => {
    const m = makeQ()
    m.ctl.toggle(liveQ)
    await tick()
    m.audio.emit('playing')
    await drop(m)
    await m.advance(61_000)
    await drop(m)
    await m.advance(61_000)
    await drop(m)
    expect(m.ctl.getState().activeQuality).toBe('high')
  })

  it('auto: back to the main stream after 5 quiet minutes, with a normal re-open', async () => {
    const m = makeQ()
    m.ctl.toggle(liveQ)
    await tick()
    m.audio.emit('playing')
    await drop(m)
    await drop(m)
    expect(m.ctl.getState().activeQuality).toBe('low')
    await m.advance(4 * 60_000)
    expect(m.ctl.getState().activeQuality).toBe('low')
    await m.advance(61_000)
    expect(m.ctl.getState().activeQuality).toBe('high')
    expect(m.audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
  })

  it('auto: a drop on the light stream postpones the way back', async () => {
    const m = makeQ()
    m.ctl.toggle(liveQ)
    await tick()
    m.audio.emit('playing')
    await drop(m)
    await drop(m)
    await m.advance(3 * 60_000)
    await drop(m)
    await m.advance(3 * 60_000)
    expect(m.ctl.getState().activeQuality).toBe('low')
    await m.advance(2 * 60_000 + 1000)
    expect(m.ctl.getState().activeQuality).toBe('high')
  })

  it('high and low never switch by themselves', async () => {
    const m = makeQ('high')
    m.ctl.toggle(liveQ)
    await tick()
    m.audio.emit('playing')
    await drop(m)
    await drop(m)
    await drop(m)
    expect(m.audio.src).toMatch(/^\/stream\/x\.mp3\?_r=\d+$/)
    m.ctl.setQuality('low')
    await m.advance(10 * 60_000)
    expect(m.ctl.getState().activeQuality).toBe('low')
  })
})
