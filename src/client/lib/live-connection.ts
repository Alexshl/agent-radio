// The Server-Sent Events connection of the app (api/live.ts). EventSource reconnects by itself after a network break, but when the server
// answers with an error status (a 502 while the app restarts) the browser closes it for ever: this class makes a new one with a growing pause.

export const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]

export interface SourceLike {
  readyState: number
  onerror: ((ev: Event) => void) | null
  onopen: ((ev: Event) => void) | null
  addEventListener(type: string, listener: () => void): void
  close(): void
}

export interface LiveTimers {
  set: (fn: () => void, ms: number) => unknown
  clear: (id: unknown) => void
}

const CLOSED = 2

export class LiveConnection {
  private es: SourceLike | null = null
  private timer: unknown = null
  private attempts = 0
  private broken = false
  private stopped = false

  constructor(
    private create: () => SourceLike,
    private topics: string[],
    // an event arrived
    private onEvent: (topic: string) => void,
    // the connection is back after a break: events may have been missed, refresh everything
    private onRecovered: () => void,
    // the connection was closed for ever by the browser (an error status): the session may be gone
    private onClosed: () => void,
    private timers: LiveTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as never) },
  ) {}

  start() {
    if (this.stopped) return
    const es = this.create()
    this.es = es
    es.onerror = () => {
      if (this.stopped || this.es !== es) return
      this.broken = true
      if (es.readyState !== CLOSED || this.timer) return
      es.close()
      this.onClosed()
      const delay = RETRY_DELAYS_MS[Math.min(this.attempts, RETRY_DELAYS_MS.length - 1)] ?? 30000
      this.attempts++
      this.timer = this.timers.set(() => {
        this.timer = null
        this.start()
      }, delay)
    }
    es.onopen = () => {
      this.attempts = 0
      if (!this.broken) return
      this.broken = false
      this.onRecovered()
    }
    for (const topic of this.topics) es.addEventListener(topic, () => this.onEvent(topic))
  }

  stop() {
    this.stopped = true
    if (this.timer) this.timers.clear(this.timer)
    this.timer = null
    this.es?.close()
    this.es = null
  }
}
