// Two-channel mode, server side of the app's voice channel (routes/voice.ts): what the user's station plays (the queue), the voice messages
// a device has to fetch, and what a device reports about them. Contract: docs/voice-channel.md.
import { and, asc, eq, inArray } from 'drizzle-orm'
import { messages } from './db/schema'
import { patchMessage } from './delivery'
import type { Device } from './devices'
import type { FullDeps } from './deps'
import { notFound } from './lib/http'
import { signedTrackUrl } from './lib/signed-url'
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
export function queueView(deps: Pick<FullDeps, 'db' | 'config' | 'library'>, st: StationRow): QueueView {
  if (!st.musicOn) return { type: 'silence' }
  const src = parseSource(st.source)
  if (src.type === 'relay') return { type: 'relay', url: src.url }
  if (src.type === 'silence') return { type: 'silence' }
  const view = (list: { id: string; title: string; artist: string; durationSec: number }[], ordered: boolean): QueueView => ({
    type: 'tracks',
    order: ordered ? 'sequential' : 'shuffle',
    tracks: list.slice(0, QUEUE_CAP).map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      durationSec: t.durationSec,
      url: signedTrackUrl(deps.config, t.id),
    })),
  })
  if (src.type === 'playlist') return view(deps.library.matching({ dir: src.dir }, QUEUE_CAP).tracks, src.order === 'ordered')
  try {
    const pl = getPlaylist(deps.db, st.userId, src.playlistId)
    return view(pl.tracks, pl.orderMode === 'ordered')
  } catch {
    // the playlist is gone: the engine would not play anything either
    return { type: 'silence' }
  }
}

export const audioPath = (id: string) => `/api/app/history/${id}/audio`

// The messages to hand to the device now (oldest first), marked as handed over. Device-routed and mixed messages that are on air, pushed
// after the device became present, each at most twice per device (once per hand-over round).
export function pendingVoice(deps: Pick<FullDeps, 'db' | 'devices'>, userId: string, dev: Device) {
  const rows = deps.db
    .select()
    .from(messages)
    .where(and(eq(messages.userId, userId), inArray(messages.status, ['onair', 'playing']), inArray(messages.route, ['device', 'both'])))
    .orderBy(asc(messages.createdAt))
    .all()
  const out = []
  for (const m of rows) {
    if (!m.clipPath || (m.pushedAt ?? 0) < dev.presentSince || !deps.devices.canOffer(m.id, dev.id, m.pushedAt)) continue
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

// A device reports what it did with an own message. Idempotent; a finished message never moves back; a message that follows the engine
// (route engine / both) is not touched; with several devices the first "started" / "played" wins and "failed" counts only when no device
// is playing it and every device that got it has failed.
export function reportDeviceState(deps: Pick<FullDeps, 'db' | 'devices'>, userId: string, id: string, device: string, state: DeviceState) {
  const { db, devices } = deps
  const m = db
    .select()
    .from(messages)
    .where(and(eq(messages.id, id), eq(messages.userId, userId)))
    .get()
  if (!m) throw notFound('Message not found')
  devices.touch(userId, device)
  if (m.route !== 'device' || (m.status !== 'onair' && m.status !== 'playing')) return
  const now = Date.now()
  const started = devices.startedBy(id)
  const failed = devices.failedBy(id)
  if (state === 'started') {
    started.add(device)
    failed.delete(device)
    if (m.status === 'onair') patchMessage(db, id, { status: 'playing', startedAt: now, reason: null })
  } else if (state === 'played') {
    started.add(device)
    patchMessage(db, id, { status: 'aired', startedAt: m.startedAt ?? now, endedAt: now, reason: null })
  } else {
    failed.add(device)
    started.delete(device)
    if (started.size > 0) return
    if (devices.offeredTo(id).every((d) => failed.has(d))) patchMessage(db, id, { status: 'failed', reason: 'device_failed', endedAt: now })
  }
}
