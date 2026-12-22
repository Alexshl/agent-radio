// Delivery of a message to the air, from "ready to play" to "played": hold while the listener is reconnecting, push to the engine,
// confirm that the engine started / finished the clip, push again once when it did not start.
//
//   waiting  -> held (clip ready) until somebody listens again; expires after HOLD_MS -> skipped (expired)
//   onair    -> pushed to the engine, not started yet (re-pushed once after START_TIMEOUT_MS) -> failed (not_started)
//   playing  -> the engine started it
//   aired    -> played to the end (startedAt / endedAt)
// Two-channel mode (devices fetch voice by a long poll, see devices.ts / voice.ts): with icecast listeners the message goes to the engine as
// always (route 'engine', or 'both' when devices are present too; its status follows the engine). With only devices present it is not
// pushed to the engine (route 'device'): onair -> a device reports "started" -> playing -> "played" -> aired; no start within
// START_TIMEOUT_MS -> offered once more -> failed (not_started); every device gone before the start -> back to waiting (within HOLD_MS).
import { basename } from 'node:path'
import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import type { Db } from './db/client'
import { messages, replies, stations } from './db/schema'
import type { FullDeps } from './deps'
import type { EngineMsgState } from './engine/client'
import { emitLive } from './live'
import { introActive } from './learn/plays'
import { LISTENER_GRACE_MS, type ListenerState } from './listeners'
import { stationById } from './stations'
import { engineClipPath } from './config'

export const HOLD_MS = LISTENER_GRACE_MS
export const START_TIMEOUT_MS = 30_000
// the engine forgets a clip it never heard of (restart): push again after this
export const LOST_AFTER_MS = 3_000

export type MessageRow = typeof messages.$inferSelect
type Part = Pick<FullDeps, 'db' | 'config' | 'engine' | 'icecast' | 'listeners' | 'airing' | 'devices'>

export type DeliveryStatus = 'waiting' | 'queued' | 'on_air_queued' | 'playing' | 'played' | 'skipped' | 'failed'

const PUBLIC_STATUS: Record<string, DeliveryStatus> = {
  waiting: 'waiting',
  queued: 'queued',
  onair: 'on_air_queued',
  playing: 'playing',
  aired: 'played',
  skipped: 'skipped',
  failed: 'failed',
}

export function deliveryView(m: MessageRow) {
  return {
    id: m.id,
    status: PUBLIC_STATUS[m.status] ?? 'failed',
    reason: m.reason,
    attempts: m.attempts,
    createdAt: m.createdAt,
    startedAt: m.startedAt,
    endedAt: m.endedAt,
  }
}

export function messageById(db: Db, id: string): MessageRow | undefined {
  return db.select().from(messages).where(eq(messages.id, id)).get()
}

export function patchMessage(db: Db, id: string, v: Partial<typeof messages.$inferInsert>) {
  db.update(messages).set(v).where(eq(messages.id, id)).run()
  const owner = db.select({ userId: messages.userId }).from(messages).where(eq(messages.id, id)).get()
  if (owner) emitLive(owner.userId, 'messages')
}

// An update that applies only while the row still is in the state that was read (status and pushedAt): the tick works from rows it read before
// an await, and a device report may have moved the message meanwhile. Returns whether it applied.
export function patchIf(db: Db, row: MessageRow, v: Partial<typeof messages.$inferInsert>): boolean {
  const r = db
    .update(messages)
    .set(v)
    .where(
      and(
        eq(messages.id, row.id),
        eq(messages.status, row.status),
        row.pushedAt === null ? isNull(messages.pushedAt) : eq(messages.pushedAt, row.pushedAt),
      ),
    )
    .run()
  if (r.changes > 0) emitLive(row.userId, 'messages')
  return r.changes > 0
}

// the length assumed for a clip whose length is unknown (a voice clip the probe could not read, an old row)
export const UNKNOWN_CLIP_SEC = 120

// bound of "the device is still busy with an earlier message": its length plus a minute
const busyMs = (m: MessageRow) => ((m.durationSec ?? UNKNOWN_CLIP_SEC) + 60) * 1000

export class Delivery {
  private busy = false
  // when a station was last seen busy with something else than a queued message (see run): the start timeout counts from there
  private occupiedAt = new Map<string, number>()

  constructor(
    private deps: Part,
    private now: () => number = () => Date.now(),
  ) {}

  private clipFile(m: MessageRow) {
    return engineClipPath(this.deps.config, basename(m.clipPath ?? ''))
  }

  // hands the clip to the engine (voice queue or the track queue of an uploaded file); throws when the engine refuses
  async push(m: MessageRow, route: 'engine' | 'both' = 'engine') {
    const { db, engine, airing } = this.deps
    const st = stationById(db, this.stationOf(m))
    if (!st) throw new Error('no station')
    // a waiting message is claimed first: the 2 s tick and a say that offers it must not both push it
    const held = m.status === 'waiting'
    if (held) {
      const claim = db
        .update(messages)
        .set({ status: 'onair', pushedAt: this.now() })
        .where(and(eq(messages.id, m.id), eq(messages.status, 'waiting')))
        .run()
      if (claim.changes === 0) return
    }
    try {
      if (m.type === 'audio') await engine.pushTrack(st.id, this.clipFile(m), m.id)
      else await engine.push(st.id, this.clipFile(m), m.id)
    } catch (e) {
      if (held) patchMessage(db, m.id, { status: 'waiting', pushedAt: null })
      throw e
    }
    if (m.type === 'audio' && m.attempts === 0) airing.start(st.id, m.text, (m.durationSec ?? 0) + 10, m.id)
    patchMessage(db, m.id, { status: 'onair', pushedAt: this.now(), attempts: m.attempts + 1, reason: null, route })
    if (route === 'both') this.deps.devices.wake(m.userId)
  }

  // two-channel mode, nobody on the stream: the clip is not pushed to the engine, the present devices fetch it by their voice poll
  private handToDevices(m: MessageRow) {
    const { db, devices } = this.deps
    const claim = db
      .update(messages)
      .set({ status: 'onair', route: 'device', pushedAt: this.now(), attempts: m.attempts + 1, reason: null })
      .where(and(eq(messages.id, m.id), eq(messages.status, 'waiting')))
      .run()
    if (claim.changes === 0) return
    emitLive(m.userId, 'messages')
    devices.wake(m.userId)
  }

  // Where a ready message goes now: the engine when the stream has listeners (and the devices too when some are present), otherwise the
  // present devices. false = nobody to give it to (the caller holds or skips it).
  private async dispatch(m: MessageRow, ls: ListenerState, stationId: string): Promise<boolean> {
    if ((ls.icecast ?? 0) > 0) {
      // learn mode: a spoken song intro is on air, the message waits for it (the 2 s tick pushes it afterwards)
      if (introActive(this.deps.db, stationId, this.now())) return false
      await this.push(m, ls.devices > 0 ? 'both' : 'engine')
      return true
    }
    if (ls.devices > 0) {
      this.handToDevices(m)
      return true
    }
    return false
  }

  private stationOf(m: MessageRow): string {
    // the station of the message's user (one station per user)
    return this.deps.db.select({ id: stations.id }).from(stations).where(eq(stations.userId, m.userId)).get()?.id ?? ''
  }

  // A clip is ready: on air when somebody listens now, held while the listener is within the grace window, otherwise skipped.
  // Returns the resulting status. A push error is thrown (the caller decides what the agent sees).
  async offer(id: string, stationId: string): Promise<'onair' | 'waiting' | 'skipped'> {
    const { db } = this.deps
    const m = messageById(db, id)
    if (!m) return 'skipped'
    const ls = await this.deps.listeners.observe(stationId)
    if (await this.dispatch(m, ls, stationId)) return 'onair'
    if (this.now() - Date.parse(m.createdAt) < HOLD_MS) {
      patchMessage(db, id, { status: 'waiting', reason: null })
      return 'waiting'
    }
    patchMessage(db, id, { status: 'skipped', reason: 'nobody_listening' })
    return 'skipped'
  }

  // Is every present device that got this message busy with another one? Busy = it plays an earlier message, or was handed one earlier that
  // it has not finished (bounded by that message's length plus a minute, 5 minutes when unknown). Then this one is only queued, not lost.
  private deviceBusy(m: MessageRow, now: number): boolean {
    const { devices } = this.deps
    const mine = devices.present(m.userId).filter((d) => {
      const r = devices.rec(m.id, d.id)
      return r && r.offers > 0 && !r.failed
    })
    if (mine.length === 0) return false
    const others = this.deps.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.userId, m.userId),
          ne(messages.id, m.id),
          inArray(messages.status, ['onair', 'playing']),
          inArray(messages.route, ['device', 'both']),
        ),
      )
      .all()
    const busyWith = (o: MessageRow, device: string) => {
      const r = devices.rec(o.id, device)
      if (o.status === 'playing') {
        // unknown to the hub (a restart): assumed to be this device's
        if (devices.knows(o.id) && !r?.started) return false
        if (r?.played || r?.failed) return false
        return now - (o.startedAt ?? now) < busyMs(o)
      }
      if (!r || r.offers === 0 || r.started || r.played || r.failed) return false
      return o.pushedAt !== null && o.pushedAt < (m.pushedAt ?? now) && now - o.pushedAt < busyMs(o)
    }
    return mine.every((d) => others.some((o) => busyWith(o, d.id)))
  }

  // a device-routed message (no engine involved): the devices report "started" / "played" (voice.ts), this only watches the time
  private checkDevice(m: MessageRow, now: number) {
    const { devices } = this.deps
    const set = (v: Partial<typeof messages.$inferInsert>) => patchIf(this.deps.db, m, v)
    if (m.status === 'playing') {
      // no "played" report: after the clip's length plus a minute it has surely finished
      const started = m.startedAt ?? now
      const limit = ((m.durationSec ?? UNKNOWN_CLIP_SEC) + 60) * 1000
      if (now - started > limit) set({ status: 'aired', startedAt: started, endedAt: started + limit - 60_000 })
      return
    }
    const young = now - Date.parse(m.createdAt) < HOLD_MS
    if (devices.present(m.userId).length === 0) {
      // every device is gone before the start: hold it for the next one while the message is young (the route stays: a device that had it
      // may still report)
      if (young) {
        devices.resetOffers(m.id)
        if (set({ status: 'waiting', pushedAt: null, attempts: 0 })) return
      } else set({ status: 'failed', reason: 'not_started' })
      return
    }
    // the start timeout runs while the message waits for a free device only
    const free = devices.freeSince(m.id, this.deviceBusy(m, now), now)
    if (free === null) return
    if (now - Math.max(m.pushedAt ?? now, free) < START_TIMEOUT_MS) return
    if (m.attempts < 2) {
      if (set({ pushedAt: now, attempts: m.attempts + 1 })) devices.wake(m.userId)
    } else if (young && devices.holdOnce(m.id)) {
      // round 2 got no start: wait for a stream listener or another device while the message is young (no third offer: the devices keep their counts)
      set({ status: 'waiting', pushedAt: null })
    } else set({ status: 'failed', reason: 'not_started' })
  }

  // a stream listener connected while the message sits with devices (not started): it goes to the engine too, the devices keep their copy
  private async alsoToEngine(m: MessageRow, stationId: string) {
    const { db, engine, airing } = this.deps
    const cur = messageById(db, m.id)
    if (cur?.status !== 'onair' || cur.route !== 'device' || !cur.clipPath) return false
    if (cur.type === 'audio') await engine.pushTrack(stationId, this.clipFile(cur), cur.id)
    else await engine.push(stationId, this.clipFile(cur), cur.id)
    if (cur.type === 'audio') airing.start(stationId, cur.text, (cur.durationSec ?? 0) + 10, cur.id)
    // the engine's own re-push (once) is still available: its first push counts as attempt 1, whatever the device rounds were
    return patchIf(db, cur, { route: 'both', pushedAt: this.now(), attempts: 1 })
  }

  // one pass over the open messages (the app runs it every 2 s)
  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      await this.run()
    } finally {
      this.busy = false
    }
  }

  // Is something else playing on the station, or a file on air / waiting for its turn? A message the engine holds as `queued` is then
  // legitimately waiting behind it (the queued clips ahead of it wait behind the same thing).
  private occupied(m: MessageRow, stationId: string, open: MessageRow[], states: Map<string, EngineMsgState>): boolean {
    // a file that is itself only queued (or unknown to the engine) is no proof that something plays
    const idle = (id: string) => id === m.id || (open.some((o) => o.id === id) && states.get(id)?.state !== 'playing')
    if (this.deps.airing.current(stationId, idle)) return true
    return open.some(
      (o) => o.id !== m.id && o.route !== 'device' && states.get(o.id)?.state === 'playing' && this.stationOf(o) === stationId,
    )
  }

  private async run() {
    const { db, engine, listeners, airing } = this.deps
    const open = db
      .select()
      .from(messages)
      .where(inArray(messages.status, ['waiting', 'onair', 'playing']))
      .all()
    if (!open.length) return
    const now = this.now()
    let states: Map<string, EngineMsgState> | null = null
    if (open.some((m) => m.status !== 'waiting' && m.route !== 'device')) {
      try {
        states = new Map((await engine.msgStates()).map((s) => [s.id, s]))
      } catch {
        states = null
      }
    }
    const sampled = new Map<string, ListenerState>()
    const sample = async (stationId: string) => {
      let ls = sampled.get(stationId)
      if (!ls) {
        ls = await listeners.observe(stationId)
        sampled.set(stationId, ls)
      }
      return ls
    }
    for (const m of open) {
      const stationId = this.stationOf(m)
      try {
        if (m.status === 'waiting') {
          if (!m.clipPath) {
            patchIf(db, m, { status: 'failed', reason: 'push_failed' })
          } else if (now - Date.parse(m.createdAt) >= HOLD_MS) {
            patchIf(db, m, { status: 'skipped', reason: 'expired' })
          } else {
            await this.dispatch(m, await sample(stationId), stationId)
          }
          continue
        }
        if (m.route === 'device') {
          if (m.status === 'onair') {
            const ls = await sample(stationId)
            if ((ls.icecast ?? 0) > 0 && !introActive(db, stationId, now) && (await this.alsoToEngine(m, stationId))) continue
          }
          this.checkDevice(m, now)
          continue
        }
        if (!states) continue
        const s = states.get(m.id)
        if (s?.state === 'done') {
          airing.end(stationId, m.id)
          patchMessage(db, m.id, {
            status: 'aired',
            startedAt: s.started ? Math.round(s.started * 1000) : (m.startedAt ?? now),
            endedAt: s.ended ? Math.round(s.ended * 1000) : now,
          })
        } else if (s?.state === 'playing') {
          const started = Math.round(s.started * 1000)
          airing.begin(stationId, m.id, started)
          // the engine never reported the end (a lost event): after the clip's length plus a minute it has surely finished
          const limit = ((m.durationSec ?? UNKNOWN_CLIP_SEC) + 60) * 1000
          if (now - started > limit) {
            airing.end(stationId, m.id)
            patchMessage(db, m.id, { status: 'aired', startedAt: started, endedAt: started + limit - 60_000 })
          } else if (m.status !== 'playing') patchMessage(db, m.id, { status: 'playing', startedAt: started })
        } else if (m.status === 'playing') {
          // it was playing and the engine no longer knows it: the engine restarted in the middle of the clip
          airing.end(stationId, m.id)
          patchMessage(db, m.id, { status: 'failed', reason: 'engine_restarted', endedAt: now })
        } else {
          const since = now - (m.pushedAt ?? now)
          const lost = !s && since >= LOST_AFTER_MS
          // queued behind something else that plays: not stuck, and the timeout counts from the moment the station was last busy
          if (s?.state === 'queued' && this.occupied(m, stationId, open, states)) this.occupiedAt.set(stationId, now)
          const stuck = since >= START_TIMEOUT_MS && now - (this.occupiedAt.get(stationId) ?? 0) >= START_TIMEOUT_MS
          if (!lost && !stuck) continue
          if (m.attempts < 2 && m.clipPath) await this.push(m, m.route === 'both' ? 'both' : 'engine')
          else {
            airing.end(stationId, m.id)
            patchMessage(db, m.id, { status: 'failed', reason: 'not_started' })
          }
        }
      } catch (e) {
        console.error(`delivery of ${m.id}:`, e instanceof Error ? e.message : e)
        // the engine keeps refusing the clip: give up after a while
        if (m.status === 'onair' && m.pushedAt && now - m.pushedAt > 4 * START_TIMEOUT_MS)
          patchMessage(db, m.id, { status: 'failed', reason: 'not_started' })
      }
    }
  }
}

// the app was restarted: messages still waiting for a slow voice will never be synthesized, and a voice reply that was being transcribed
// is not any more (failed: the owner can retry it or delete it)
export function closeStale(db: Db) {
  db.update(messages).set({ status: 'failed', reason: 'app_restarted' }).where(eq(messages.status, 'queued')).run()
  db.update(replies)
    .set({ status: 'failed', error: 'The app was restarted during transcription' })
    .where(eq(replies.status, 'transcribing'))
    .run()
}
