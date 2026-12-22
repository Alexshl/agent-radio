import { describe, expect, it, vi } from 'vitest'
import { LiveConnection, RETRY_DELAYS_MS, type SourceLike } from './live-connection'

class FakeSource implements SourceLike {
  readyState = 1
  onerror: ((ev: Event) => void) | null = null
  onopen: ((ev: Event) => void) | null = null
  closed = false
  handlers = new Map<string, () => void>()
  addEventListener(type: string, fn: () => void) {
    this.handlers.set(type, fn)
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
}

function setup() {
  const sources: FakeSource[] = []
  const queue: { fn: () => void; ms: number; id: number }[] = []
  let seq = 0
  const timers = {
    set: (fn: () => void, ms: number) => {
      queue.push({ fn, ms, id: ++seq })
      return seq
    },
    clear: (id: unknown) => {
      const i = queue.findIndex((q) => q.id === id)
      if (i >= 0) queue.splice(i, 1)
    },
  }
  const onEvent = vi.fn()
  const onRecovered = vi.fn()
  const onClosed = vi.fn()
  const conn = new LiveConnection(
    () => {
      const s = new FakeSource()
      sources.push(s)
      return s
    },
    ['messages', 'station'],
    onEvent,
    onRecovered,
    onClosed,
    timers,
  )
  return { conn, sources, queue, onEvent, onRecovered, onClosed }
}

const first = (t: { sources: FakeSource[] }) => t.sources[0] as FakeSource

describe('LiveConnection', () => {
  it('forwards topic events', () => {
    const t = setup()
    t.conn.start()
    first(t).handlers.get('station')?.()
    expect(t.onEvent).toHaveBeenCalledWith('station')
  })

  it('a break that EventSource retries by itself refreshes on open and creates nothing new', () => {
    const t = setup()
    t.conn.start()
    first(t).readyState = 0
    first(t).onerror?.(new Event('error'))
    expect(t.queue).toHaveLength(0)
    first(t).onopen?.(new Event('open'))
    expect(t.onRecovered).toHaveBeenCalledTimes(1)
    first(t).onopen?.(new Event('open'))
    expect(t.onRecovered).toHaveBeenCalledTimes(1)
    expect(t.sources).toHaveLength(1)
  })

  it('a CLOSED source (502 during a restart) is recreated with a growing pause and refreshes when open again', () => {
    const t = setup()
    t.conn.start()
    for (let i = 0; i < RETRY_DELAYS_MS.length + 2; i++) {
      const s = t.sources[t.sources.length - 1] as FakeSource
      s.readyState = 2
      s.onerror?.(new Event('error'))
      expect(t.queue).toHaveLength(1)
      expect(t.queue[0]?.ms).toBe(RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)])
      t.queue.shift()?.fn()
    }
    expect(t.onClosed).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 2)
    const last = t.sources[t.sources.length - 1] as FakeSource
    last.onopen?.(new Event('open'))
    expect(t.onRecovered).toHaveBeenCalledTimes(1)
    // the pause starts again after a successful open
    last.readyState = 2
    last.onerror?.(new Event('error'))
    expect(t.queue[0]?.ms).toBe(RETRY_DELAYS_MS[0])
  })

  it('stop() cancels the pending retry and closes the source: no leak, no new source', () => {
    const t = setup()
    t.conn.start()
    first(t).readyState = 2
    first(t).onerror?.(new Event('error'))
    t.conn.stop()
    expect(t.queue).toHaveLength(0)
    t.conn.start()
    expect(t.sources).toHaveLength(1)
    const t2 = setup()
    t2.conn.start()
    t2.conn.stop()
    expect(first(t2).closed).toBe(true)
  })

  it('an error of an old source does not start a second retry', () => {
    const t = setup()
    t.conn.start()
    const old = first(t)
    old.readyState = 2
    old.onerror?.(new Event('error'))
    t.queue.shift()?.fn()
    old.onerror?.(new Event('error'))
    expect(t.queue).toHaveLength(0)
  })
})
