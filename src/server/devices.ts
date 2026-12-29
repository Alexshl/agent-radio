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
export const RE_OFFER_MS = 30_000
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

// what one device did with one message
interface Rec {
  // how many times it was handed to the device, and the hand-over round (pushedAt) of the last time
  offers: number
  round: number | null
  // when it was handed to the device the last time (a response may be lost on the way)
  offeredAt: number
  started: boolean
  played: boolean
  failed: boolean
}

interface MsgTrack {
  at: number
  recs: Map<string, Rec>
  // since when the message waits for a free device (not behind another message the device plays); null = not measured yet
  freeSince: number | null
  wasBusy: boolean
  // it went back to waiting once because round 2 got no start
  heldOnce: boolean
}

export class DeviceHub {
  private users = new Map<string, Map<string, Device>>()
  private msgs = new Map<string, MsgTrack>()
  // messages of a backlog that stay playable (voice.ts), until when
  private kept = new Map<string, number>()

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

  // a report of a known, present device refreshes its sighting; a deleted or long gone device is not brought back by a report
  refresh(userId: string, deviceId: string) {
    const d = this.users.get(userId)?.get(deviceId)
    if (!d || !this.isPresent(d)) return
    d.lastSeen = this.now()
    this.markSeen(userId)
  }

  // ---- per message x device bookkeeping (device-routed and mixed delivery) ----
  private track(id: string): MsgTrack {
    let t = this.msgs.get(id)
    if (!t) {
      const now = this.now()
      for (const [k, v] of this.msgs) if (now - v.at > TRACK_TTL_MS) this.msgs.delete(k)
      t = { at: now, recs: new Map(), freeSince: null, wasBusy: false, heldOnce: false }
      this.msgs.set(id, t)
    }
    return t
  }

  keep(id: string, ms: number) {
    const now = this.now()
    for (const [k, until] of this.kept) if (until <= now) this.kept.delete(k)
    this.kept.set(id, now + ms)
  }

  isKept(id: string): boolean {
    return (this.kept.get(id) ?? 0) > this.now()
  }

  knows(id: string): boolean {
    return this.msgs.has(id)
  }

  rec(id: string, deviceId: string): Rec | undefined {
    return this.msgs.get(id)?.recs.get(deviceId)
  }

  private recOf(id: string, deviceId: string): Rec {
    const t = this.track(id)
    let r = t.recs.get(deviceId)
    if (!r) {
      r = { offers: 0, round: null, offeredAt: 0, started: false, played: false, failed: false }
      t.recs.set(deviceId, r)
    }
    return r
  }

  // may the device get the message now? Never after it started or played it; at most MAX_DEVICE_OFFERS times. A new hand-over round (pushedAt)
  // allows the next offer at once; inside the same round only when `retryOk` (inside the poll-gap window) and the first offer is older than
  // RE_OFFER_MS without any report: its response may have been lost (the phone changed networks with the poll open).
  canOffer(id: string, deviceId: string, round: number | null, retryOk = false): boolean {
    const r = this.rec(id, deviceId)
    if (!r) return true
    if (r.started || r.played || r.offers >= MAX_DEVICE_OFFERS) return false
    return r.round !== round || (retryOk && this.now() - r.offeredAt >= RE_OFFER_MS)
  }

  markOffered(id: string, deviceId: string, round: number | null) {
    const r = this.recOf(id, deviceId)
    r.offers++
    r.round = round
    r.offeredAt = this.now()
  }

  // a device report; started / played are final for that device (idempotent), failed clears a start of the same device
  report(id: string, deviceId: string, state: 'started' | 'played' | 'failed') {
    const r = this.recOf(id, deviceId)
    if (state === 'started') {
      r.started = true
      r.failed = false
    } else if (state === 'played') {
      r.started = true
      r.played = true
      r.failed = false
    } else if (!r.played) {
      r.failed = true
      r.started = false
    }
  }

  // somebody started or played it
  anyStarted(id: string): boolean {
    for (const r of this.msgs.get(id)?.recs.values() ?? []) if (r.started || r.played) return true
    return false
  }

  // was the message handed to the device? Unknown to the hub (the app restarted): assumed yes, the stored route says it went to devices.
  handedTo(id: string, deviceId: string): boolean {
    if (!this.msgs.has(id)) return true
    return (this.rec(id, deviceId)?.offers ?? 0) > 0
  }

  // the message went back to waiting: devices may get it again from scratch (what they started or played stays)
  resetOffers(id: string) {
    const t = this.msgs.get(id)
    if (!t) return
    t.freeSince = null
    t.wasBusy = false
    for (const r of t.recs.values()) {
      r.offers = 0
      r.round = null
      r.failed = false
    }
  }

  // The start timeout runs only while the message waits for a free device: the moment it became free (set at the first call after a busy spell)
  freeSince(id: string, busy: boolean, now: number): number | null {
    const t = this.track(id)
    if (busy) {
      t.freeSince = null
      t.wasBusy = true
    } else if (t.freeSince === null) t.freeSince = t.wasBusy ? now : 0
    return t.freeSince
  }

  // true the first time (round 2 got no start: hold the message once), false after
  holdOnce(id: string): boolean {
    const t = this.track(id)
    if (t.heldOnce) return false
    t.heldOnce = true
    return true
  }
}
