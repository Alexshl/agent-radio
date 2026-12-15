// Two-channel mode: devices (the iOS app) play the music themselves and fetch voice messages by a long poll instead of opening /stream.
// A device is "present" while its voice poll is open or was seen within DEVICE_PRESENT_MS. Presence lives in memory; every sighting also
// refreshes stations.lastListenerSeenAt, so the 180 s listener grace survives an app restart.
import { eq } from 'drizzle-orm'
import type { Db } from './db/client'
import { stations } from './db/schema'
import { HttpError } from './lib/http'
import { emitLive } from './live'

export const DEVICE_PRESENT_MS = 60_000
export const MAX_VOICE_POLLS_PER_USER = 10
export const MAX_DEVICE_OFFERS = 2
export const DEVICE_ID = /^[A-Za-z0-9-]{1,64}$/
// bookkeeping of a message is dropped after this long (a message is long finished by then)
const TRACK_TTL_MS = 3 * 3600_000

interface Poll {
  wake: () => void
  cancel: () => void
}

export interface Device {
  id: string
  // start of the current continuous presence: a device never gets messages handed over before it
  presentSince: number
  lastSeen: number
  poll: Poll | null
}

interface MsgTrack {
  at: number
  // per device: how many times the message was handed to it, and the hand-over round (pushedAt) of the last time
  offers: Map<string, { count: number; round: number | null }>
  started: Set<string>
  failed: Set<string>
}

export class DeviceHub {
  private users = new Map<string, Map<string, Device>>()
  private msgs = new Map<string, MsgTrack>()

  constructor(
    private db: Db,
    private now: () => number = () => Date.now(),
  ) {}

  private isPresent(d: Device) {
    return d.poll !== null || this.now() - d.lastSeen <= DEVICE_PRESENT_MS
  }

  private devicesOf(userId: string) {
    let m = this.users.get(userId)
    if (!m) {
      m = new Map()
      this.users.set(userId, m)
    }
    return m
  }

  present(userId: string): Device[] {
    const m = this.users.get(userId)
    if (!m) return []
    const out: Device[] = []
    for (const [id, d] of m) {
      if (this.isPresent(d)) out.push(d)
      else if (!d.poll) m.delete(id)
    }
    if (m.size === 0) this.users.delete(userId)
    return out
  }

  count(userId: string): number {
    return this.present(userId).length
  }

  private markSeen(userId: string) {
    this.db.update(stations).set({ lastListenerSeenAt: this.now() }).where(eq(stations.userId, userId)).run()
  }

  // a sighting of the device (a poll, a state report); returns it
  touch(userId: string, deviceId: string): Device {
    const devs = this.devicesOf(userId)
    const now = this.now()
    let d = devs.get(deviceId)
    const fresh = !d || !this.isPresent(d)
    if (!d || fresh) {
      d = { id: deviceId, presentSince: now, lastSeen: now, poll: d?.poll ?? null }
      devs.set(deviceId, d)
    }
    d.lastSeen = now
    this.markSeen(userId)
    if (fresh) emitLive(userId, 'live')
    return d
  }

  // the device says it is gone (DELETE /voice/device)
  remove(userId: string, deviceId: string) {
    const d = this.users.get(userId)?.get(deviceId)
    if (!d) return
    d.poll?.cancel()
    this.users.get(userId)?.delete(deviceId)
    if (this.users.get(userId)?.size === 0) this.users.delete(userId)
    // the grace window counts from now
    this.markSeen(userId)
    emitLive(userId, 'live')
  }

  // a message was handed over: open polls of the user look for it
  wake(userId: string) {
    for (const d of [...(this.users.get(userId)?.values() ?? [])]) d.poll?.wake()
  }

  // Long poll: `fetch` returns what the device should get now (and marks it as handed over). Resolves at once with something, or after
  // waitSec with [], or when the request is aborted / the device polls again / the device is removed.
  poll<T>(userId: string, deviceId: string, waitSec: number, signal: AbortSignal, fetch: (d: Device) => T[]): Promise<T[]> {
    const devs = this.devicesOf(userId)
    const open = [...devs.values()].filter((x) => x.poll && x.id !== deviceId).length
    if (open >= MAX_VOICE_POLLS_PER_USER) throw new HttpError(429, 'too_many_polls', 'Too many open voice polls')
    const d = this.touch(userId, deviceId)
    // a new poll of the same device replaces the old one
    d.poll?.cancel()
    const first = fetch(d)
    if (first.length || waitSec <= 0 || signal.aborted) return Promise.resolve(first)
    return new Promise<T[]>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const me: Poll = { wake: () => {}, cancel: () => {} }
      const done = (v: T[]) => {
        if (timer) clearTimeout(timer)
        timer = undefined
        signal.removeEventListener('abort', onAbort)
        if (d.poll === me) {
          d.poll = null
          // presence goes on for DEVICE_PRESENT_MS after the poll ends
          d.lastSeen = this.now()
        }
        resolve(v)
      }
      const onAbort = () => done([])
      me.wake = () => {
        const r = fetch(d)
        if (r.length) done(r)
      }
      me.cancel = () => done([])
      d.poll = me
      timer = setTimeout(() => done([]), waitSec * 1000)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  // ---- per-message bookkeeping (device-routed delivery) ----
  private track(id: string): MsgTrack {
    let t = this.msgs.get(id)
    if (!t) {
      const now = this.now()
      for (const [k, v] of this.msgs) if (now - v.at > TRACK_TTL_MS) this.msgs.delete(k)
      t = { at: now, offers: new Map(), started: new Set(), failed: new Set() }
      this.msgs.set(id, t)
    }
    return t
  }

  // may the device get the message in this hand-over round (pushedAt)? At most MAX_DEVICE_OFFERS times, once per round.
  canOffer(id: string, deviceId: string, round: number | null): boolean {
    const o = this.msgs.get(id)?.offers.get(deviceId)
    return !o || (o.count < MAX_DEVICE_OFFERS && o.round !== round)
  }

  markOffered(id: string, deviceId: string, round: number | null) {
    const t = this.track(id)
    t.offers.set(deviceId, { count: (t.offers.get(deviceId)?.count ?? 0) + 1, round })
  }

  startedBy(id: string): Set<string> {
    return this.track(id).started
  }

  failedBy(id: string): Set<string> {
    return this.track(id).failed
  }

  offeredTo(id: string): string[] {
    return [...(this.msgs.get(id)?.offers.keys() ?? [])]
  }

  // the message went back to waiting: a device may get it again from scratch
  reset(id: string) {
    this.msgs.delete(id)
  }
}
