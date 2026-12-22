// Two-channel mode, server side of the app's voice channel (routes/voice.ts): what the user's station plays (the queue), the voice messages
// a device has to fetch, and what a device reports about them. Contract: docs/voice-channel.md.
import { and, asc, eq, gte, inArray, or } from 'drizzle-orm'
import { messages } from './db/schema'
import { patchIf } from './delivery'
import type { Device } from './devices'
import type { FullDeps } from './deps'
import { notFound } from './lib/http'
import { trackUrlSigner } from './lib/signed-url'
import { type StationRow, parseSource } from './stations'
import { getPlaylist } from './playlists'

export type DeviceState = 'started' | 'played' | 'failed'

export type QueueView =
  | { type: 'relay'; url: string }
  | { type: 'silence' }
  | {
      type: 'tracks'
      order: 'shuffle' | 'sequential'
      tracks: { id: string; title: string; artist: string; durationSec: number; url: string }[]
    }

export const QUEUE_CAP = 5000

// What the station plays now, in the order the engine uses for that source (folder: by path; own playlist: by position).
// A missing or empty folder / playlist plays nothing: silence. `ignoreSwitch`: the device keeps its own music switch (two-channel mode),
// so the station's musicOn does not silence its queue.
export function queueView(deps: Pick<FullDeps, 'db' | 'config' | 'library'>, st: StationRow, ignoreSwitch = false): QueueView {
  if (!st.musicOn && !ignoreSwitch) return { type: 'silence' }
  const src = parseSource(st.source)
  if (src.type === 'relay') return { type: 'relay', url: src.url }
  if (src.type === 'silence') return { type: 'silence' }
  const view = (list: { id: string; title: string; artist: string; durationSec: number }[], ordered: boolean): QueueView => {
    if (list.length === 0) return { type: 'silence' }
    const sign = trackUrlSigner(deps.config)
    return {
      type: 'tracks',
      order: ordered ? 'sequential' : 'shuffle',
      tracks: list
        .slice(0, QUEUE_CAP)
        .map((t) => ({ id: t.id, title: t.title, artist: t.artist, durationSec: t.durationSec, url: sign(t.id) })),
    }
  }
  try {
    if (src.type === 'playlist') return view(deps.library.matching({ dir: src.dir }, QUEUE_CAP).tracks, src.order === 'ordered')
    const pl = getPlaylist(deps.db, st.userId, src.playlistId)
    return view(pl.tracks, pl.orderMode === 'ordered')
  } catch {
    // the folder or the playlist is gone: the engine would not play anything either
    return { type: 'silence' }
  }
}

export const audioPath = (id: string) => `/api/app/history/${id}/audio`

// a message the device missed (a gap between two polls) is still handed over this long after the push
export const POLL_GAP_MS = 180_000

// The messages to hand to the device now (oldest first), marked as handed over: device-routed and mixed messages pushed after the device
// became present. Besides the ones on air this includes the ones that finished meanwhile (the engine played a mixed one, another device
// played a device one) within POLL_GAP_MS of the push: a device that has not started or played it must still get it. Never to a device
// that started or played it; offers are counted in memory, so repeats are possible (the client drops them by id).
export function pendingVoice(deps: Pick<FullDeps, 'db' | 'devices'>, userId: string, dev: Device) {
  const now = Date.now()
  const rows = deps.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        inArray(messages.route, ['device', 'both']),
        // finished rows only from the window (the table keeps weeks of history)
        or(
          inArray(messages.status, ['onair', 'playing']),
          and(inArray(messages.status, ['aired', 'failed']), gte(messages.pushedAt, now - POLL_GAP_MS)),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .all()
  const out = []
  for (const m of rows) {
    if (!m.clipPath || (m.pushedAt ?? 0) < dev.presentSince) continue
    if (
      (m.status === 'failed' && m.reason !== 'not_started') ||
      !deps.devices.canOffer(m.id, dev.id, m.pushedAt, now - (m.pushedAt ?? 0) <= POLL_GAP_MS)
    )
      continue
    deps.devices.markOffered(m.id, dev.id, m.pushedAt)
    out.push({
      id: m.id,
      session: m.session,
      text: m.text,
      durationSec: m.durationSec,
      createdAt: m.createdAt,
      audioUrl: audioPath(m.id),
    })
  }
  return out
}

// A device reports what it did with an own message. Idempotent. Reports of every message that went to devices are recorded per device
// (also the mixed ones, whose status follows the engine). For a device-only message: the first started / played sets the status, also for a
// message that went back to waiting (the device had it) or failed as not_started (a late true report wins); a finished message never moves
// back; failed is final only when nobody started it and no present device can still play it.
export function reportDeviceState(deps: Pick<FullDeps, 'db' | 'devices'>, userId: string, id: string, device: string, state: DeviceState) {
  const { db, devices } = deps
  const m = db
    .select()
    .from(messages)
    .where(and(eq(messages.id, id), eq(messages.userId, userId)))
    .get()
  if (!m) throw notFound('Message not found')
  devices.refresh(userId, device)
  if (m.route !== 'device' && m.route !== 'both') return
  const handed = (m.status !== 'waiting' && m.status !== 'skipped') || devices.handedTo(id, device)
  if (!handed) return
  devices.report(id, device, state)
  const now = Date.now()
  // a late true report wins over the engine's / the timeout's verdict: not_started, or expired while the message waited
  const lateOk = (m.status === 'failed' && m.reason === 'not_started') || (m.status === 'skipped' && m.reason === 'expired')
  // a mixed message follows the engine, except for that late word of a device
  if (m.route === 'both' && !lateOk) return
  const open = m.status === 'onair' || m.status === 'playing' || m.status === 'waiting'
  if (state === 'started') {
    // a late word of a mixed message moves it to the device route: the engine tick would roll it back to failed (engine_restarted)
    if (m.status !== 'playing' && (open || lateOk))
      patchIf(db, m, {
        status: 'playing',
        startedAt: m.startedAt ?? now,
        endedAt: null,
        reason: null,
        ...(lateOk ? { route: 'device' } : {}),
      })
  } else if (state === 'played') {
    if (open || lateOk) patchIf(db, m, { status: 'aired', startedAt: m.startedAt ?? now, endedAt: now, reason: null })
  } else if (m.status === 'onair' || m.status === 'playing') {
    if (devices.anyStarted(id)) return
    const canStill = devices.present(userId).some((d) => !devices.rec(id, d.id)?.failed)
    if (!canStill) patchIf(db, m, { status: 'failed', reason: 'device_failed', endedAt: now })
  }
}
