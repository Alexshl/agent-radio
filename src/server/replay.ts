// "Повторить в эфир": the user's own earlier messages go back into the user's radio stream (voice over the ducked music), so every
// listener hears them: VLC, the browser, a future app.
// Every replayed message is a NEW history row (same session / host / text, note = 'replay') that goes through the normal delivery
// (hold while the listener reconnects, push, play confirmation), so its status is as honest as that of any other message. The original
// row stays untouched; replays are never replayed again, never count into the hourly limit and are hidden from "last messages".
import { copyFileSync, existsSync, linkSync, mkdirSync, statSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { messages } from './db/schema'
import type { FullDeps } from './deps'
import { HttpError, badRequest, notFound } from './lib/http'
import { newId, nowIso } from './lib/ids'
import { emitLive } from './live'
import { REPLAY_NOTE, ROUTING_NOTE, clipSeconds, speechOfMessage } from './say'
import type { StationRow } from './stations'
import { assertDiskFree } from './uploads'
import type { UserRow } from './lib/auth'
import { clipsDir } from './config'

type MessageRow = typeof messages.$inferSelect

export const MAX_REPLAY = 3

export const replayBody = z.union([
  z.object({ count: z.number().int().min(1).max(MAX_REPLAY) }),
  z.object({ id: z.string().min(1).max(100) }),
])

// aired: on its way to the listeners now; waiting: the listener is reconnecting, the messages are held; skipped: nobody listens
export type ReplayResult = { status: 'aired' | 'waiting' | 'skipped'; listeners: number; ids: string[] }

const hasClip = (m: MessageRow) => !!m.clipPath && existsSync(m.clipPath)
// spoken messages can always be synthesized again; an audio file only exists as its clip
const replayable = (m: MessageRow) =>
  m.note !== REPLAY_NOTE && m.note !== ROUTING_NOTE && (m.type === 'voice' || (m.type === 'audio' && hasClip(m)))

// A replay gets its own name for the clip file: a hard link (no extra disk space, and deleting one name leaves the other intact), a copy
// when the filesystem cannot link. The link shares the file's time: it is touched, or the hourly clip sweep (by age of the file) would remove
// the replay's clip as soon as the original is old.
export function copyClip(from: string, to: string) {
  try {
    linkSync(from, to)
    const now = new Date()
    utimesSync(to, now, now)
    return
  } catch (e) {
    if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'ENOSYS'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
  }
  assertDiskFree(dirname(to), statSync(from).size)
  copyFileSync(from, to)
}

export async function replayMessages(
  deps: FullDeps,
  p: { user: UserRow; station: StationRow; body: z.infer<typeof replayBody> },
): Promise<ReplayResult> {
  const { db, config, tts, delivery, listeners: tracker } = deps
  const { user, station: st, body } = p
  deps.replayLimiter.check(user.id)

  let picked: MessageRow[]
  if ('id' in body) {
    const m = db
      .select()
      .from(messages)
      .where(and(eq(messages.id, body.id), eq(messages.userId, user.id)))
      .get()
    if (!m) throw notFound('Message not found')
    if (!replayable(m)) throw badRequest('not_replayable', 'This message has no audio to replay')
    picked = [m]
  } else {
    const rows = db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), inArray(messages.type, ['voice', 'audio'])))
      .orderBy(desc(messages.createdAt))
      .limit(200)
      .all()
    // newest N first, then played oldest first
    picked = rows.filter(replayable).slice(0, body.count).reverse()
  }
  if (picked.length === 0) throw notFound('Nothing to replay yet')

  const ls = await tracker.observe(st.id)
  if (ls.listeners === null) throw new HttpError(503, 'engine_unavailable', 'Streaming server is not reachable')
  const listeners = ls.listeners
  if (listeners === 0 && !ls.recentlyListening) return { status: 'skipped', listeners, ids: [] }

  const release = deps.userLock.acquire(user.id)
  try {
    const clipsPath = clipsDir(config)
    mkdirSync(clipsPath, { recursive: true })
    const ids: string[] = []
    let status: ReplayResult['status'] = 'aired'
    for (const m of picked) {
      let clip = hasClip(m) ? (m.clipPath as string) : null
      if (!clip) {
        try {
          clip = await tts.makeClip({
            text: await speechOfMessage(deps, user, m),
            voice: user.voice,
            lang: user.lang,
            chime: st.chime,
            rate: user.speechRate,
            userId: user.id,
          })
          m.durationSec ??= await clipSeconds(deps, clip)
          db.update(messages)
            .set({ clipPath: clip, clipCreatedAt: nowIso(), durationSec: m.durationSec })
            .where(eq(messages.id, m.id))
            .run()
        } catch (e) {
          console.error('replay synthesize failed:', e instanceof Error ? e.message : e)
          throw new HttpError(502, 'tts_failed', 'Could not synthesize the message')
        }
      }
      // its own name for the file: clip retention of the original must not pull the file from under the replay
      const id = newId()
      const copy = join(clipsPath, `${id}.mp3`)
      copyClip(clip, copy)
      db.insert(messages)
        .values({
          id,
          userId: user.id,
          session: m.session,
          host: m.host,
          text: m.text,
          spokenText: m.spokenText,
          type: m.type,
          durationSec: m.durationSec,
          status: 'waiting',
          clipPath: copy,
          clipCreatedAt: nowIso(),
          note: REPLAY_NOTE,
          createdAt: nowIso(),
        })
        .run()
      emitLive(user.id, 'messages')
      try {
        const res = await delivery.offer(id, st.id)
        if (res === 'waiting') status = 'waiting'
      } catch (e) {
        console.error('replay failed:', e instanceof Error ? e.message : e)
        db.update(messages).set({ status: 'failed', reason: 'push_failed' }).where(eq(messages.id, id)).run()
        emitLive(user.id, 'messages')
        throw new HttpError(502, 'replay_failed', 'Could not put the message on air')
      }
      ids.push(id)
    }
    return { status, listeners, ids }
  } finally {
    release()
  }
}
