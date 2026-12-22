import { HttpError } from './http'

// Fixed-window counter in memory (one app process). `limit` hits per `windowMs` per key.
export class RateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>()

  constructor(
    private limit: number,
    private windowMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  check(key: string): void {
    const t = this.now()
    const h = this.hits.get(key)
    if (!h || t - h.windowStart >= this.windowMs) {
      this.hits.set(key, { windowStart: t, count: 1 })
      if (this.hits.size > 10_000) this.sweep(t)
      return
    }
    h.count++
    if (h.count > this.limit) {
      const retry = Math.max(1, Math.ceil((h.windowStart + this.windowMs - t) / 1000))
      throw new HttpError(429, 'rate_limited', 'Too many requests, please try again in a minute', { 'Retry-After': String(retry) })
    }
  }

  private sweep(t: number) {
    for (const [k, h] of this.hits) if (t - h.windowStart >= this.windowMs) this.hits.delete(k)
  }
}

// At most `max` jobs run at once, up to `queue` more wait; anything beyond that is refused with 429 + Retry-After.
// Used for the password hash checks: they run in the shared thread pool, a flood of logins must not starve the rest of the server.
export class ConcurrencyGate {
  private running = 0
  private waiting: Array<() => void> = []

  constructor(
    private max: number,
    private queue: number,
    private retryAfterSec = 2,
  ) {}

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.running >= this.max) {
      if (this.waiting.length >= this.queue) {
        throw new HttpError(429, 'rate_limited', 'Too many requests, please try again in a moment', {
          'Retry-After': String(this.retryAfterSec),
        })
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.running++
    }
    try {
      return await job()
    } finally {
      // hand the slot to the next waiting job (the count stays), or free it
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }
}
