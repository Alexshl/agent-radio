// Hourly cleanup: messages older than 30 days, clip files (voice clips and uploaded audio) older than 7 days, expired sessions / links.
import { readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { and, isNotNull, isNull, like, lt, sql } from 'drizzle-orm'
import type { Config } from './config'
import type { Db } from './db/client'
import { invites, messages, replies, routeLog, sessions, tracks } from './db/schema'
import { cleanupReplies } from './replies'
import { INCOMING_DIR } from './uploads'

export interface CleanupResult {
  messages: number
  clips: number
  // files nothing in the database points at (a crashed upload) that were removed
  orphans: number
}

// a file in a folder that only the app writes into is an orphan when no row references its name (names are unique ids, so a data folder
// mounted elsewhere changes nothing) and it is older than this
const ORPHAN_AGE_MS = 86400_000

function sweepOrphans(dir: string, referenced: Set<string>, now: number): number {
  let n = 0
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      try {
        const st = statSync(p)
        if (!st.isFile() || referenced.has(f) || now - st.mtimeMs < ORPHAN_AGE_MS) continue
        unlinkSync(p)
        n++
      } catch {
        // gone meanwhile
      }
    }
  } catch {
    // no such folder yet
  }
  return n
}

export function cleanup(db: Db, config: Config, now = Date.now()): CleanupResult {
  const msgCutoff = new Date(now - config.messageRetentionMs).toISOString()
  const clipCutoff = new Date(now - config.maxClipAgeMs).toISOString()
  const deleted = db.delete(messages).where(lt(messages.createdAt, msgCutoff)).returning({ id: messages.id }).all().length
  // the file is gone 7 days after the clip was made (not after the message: a replay can make it much later): do not keep pointing at it
  db.update(messages)
    .set({ clipPath: null })
    .where(and(isNotNull(messages.clipPath), sql`coalesce(${messages.clipCreatedAt}, ${messages.createdAt}) < ${clipCutoff}`))
    .run()
  const nowIso = new Date(now).toISOString()
  db.delete(sessions).where(lt(sessions.expiresAt, nowIso)).run()
  db.delete(invites)
    .where(lt(invites.expiresAt, new Date(now - 7 * 86400_000).toISOString()))
    .run()

  cleanupReplies(db, now)
  // routed replies have no message to cascade from; they and their journal live as long as messages
  const gone = db
    .delete(replies)
    .where(and(isNull(replies.messageId), lt(replies.createdAt, msgCutoff)))
    .returning({ audioPath: replies.audioPath })
    .all()
  for (const g of gone) if (g.audioPath) rmSync(g.audioPath, { force: true })
  db.delete(routeLog).where(lt(routeLog.createdAt, msgCutoff)).run()

  let clips = 0
  const dir = join(config.sharedDir, 'clips')
  try {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (now - statSync(p).mtimeMs > config.maxClipAgeMs) {
        unlinkSync(p)
        clips++
      }
    }
  } catch {
    // no clips yet
  }
  // upload leftovers (a crashed request): nothing legitimate stays in there for an hour
  try {
    const up = join(config.dataDir, 'uploads')
    for (const f of readdirSync(up)) {
      const p = join(up, f)
      if (now - statSync(p).mtimeMs > 3600_000) unlinkSync(p)
    }
  } catch {
    // no uploads folder
  }
  // audio of voice replies that no reply row points at, and temp files of music uploads that died half way
  const replyAudio = new Set(
    db
      .select({ p: replies.audioPath })
      .from(replies)
      .where(isNotNull(replies.audioPath))
      .all()
      .map((r) => basename(r.p as string)),
  )
  const libraryRoot = resolve(config.musicDir)
  const indexed = new Set(
    db
      .select({ p: tracks.path })
      .from(tracks)
      .where(like(tracks.path, `${INCOMING_DIR}/%`))
      .all()
      .map((r) => basename(r.p)),
  )
  const orphans =
    sweepOrphans(join(config.dataDir, 'replies'), replyAudio, now) + sweepOrphans(join(libraryRoot, INCOMING_DIR), indexed, now)
  return { messages: deleted, clips, orphans }
}
