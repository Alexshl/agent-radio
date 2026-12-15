// Hourly cleanup: messages older than 30 days, clip files (voice clips and uploaded audio) older than 7 days, expired sessions / links.
import { readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { and, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import type { Config } from './config'
import type { Db } from './db/client'
import { invites, messages, replies, routeLog, sessions } from './db/schema'
import { cleanupReplies } from './replies'

export interface CleanupResult {
  messages: number
  clips: number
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
  return { messages: deleted, clips }
}
