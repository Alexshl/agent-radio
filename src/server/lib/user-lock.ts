import { HttpError } from './http'

// At most one slow job (TTS, ffmpeg) per user at a time; a second one is refused with 429 instead of piling up.
export class UserLock {
  private busy = new Set<string>()

  acquire(userId: string): () => void {
    if (this.busy.has(userId)) throw new HttpError(429, 'busy', 'Another message is still being processed', { 'Retry-After': '3' })
    this.busy.add(userId)
    let released = false
    return () => {
      if (released) return
      released = true
      this.busy.delete(userId)
    }
  }
}

// Spoken messages of one user wait for each other in arrival order (the second agent's message is not lost): a turn is taken at once (a
// full queue is refused with 429), `ready` resolves when the earlier ones are done, `release` hands the turn on (once; also safe to call
// for a turn that never started).
export const MAX_SAY_WAITING = 5

export type SayTurn = { ready: Promise<void>; release: () => void }

export class SayQueue {
  private tails = new Map<string, { done: Promise<void>; count: number }>()

  enter(userId: string): SayTurn {
    const tail = this.tails.get(userId)
    // one running + MAX_SAY_WAITING waiting
    if (tail && tail.count > MAX_SAY_WAITING)
      throw new HttpError(429, 'busy', 'Too many messages are waiting to be spoken', { 'Retry-After': '10' })
    let finish: () => void = () => {}
    const done = new Promise<void>((resolve) => (finish = resolve))
    const entry = { done, count: (tail?.count ?? 0) + 1 }
    this.tails.set(userId, entry)
    const ready = tail?.done ?? Promise.resolve()
    let released = false
    return {
      ready,
      release: () => {
        if (released) return
        released = true
        finish()
        // the last one out clears the entry; otherwise the count of the newest tail goes down
        const cur = this.tails.get(userId)
        if (!cur) return
        if (cur === entry) this.tails.delete(userId)
        else cur.count--
      },
    }
  }
}
