// Voice replies to a Claude Code session: transcription of a dictated reply, and the inbox a hook of that session reads (GET /api/replies).
import { EventEmitter } from 'node:events'
import { existsSync, statSync, rmSync } from 'node:fs'
import { and, eq, inArray, isNotNull, lt } from 'drizzle-orm'
import type { Db } from './db/client'
import { messages, replies } from './db/schema'
import { nowIso } from './lib/ids'
import type { Stt } from './stt'

export type ReplyRow = typeof replies.$inferSelect

export const REPLY_NEW_TTL_MS = 24 * 3600_000
export const REPLY_AUDIO_TTL_MS = 7 * 86400_000
export const MAX_WAIT_SEC = 120

// a reply became 'new': wakes the long-poll of the same user + Claude Code session
const bus = new EventEmitter()
bus.setMaxListeners(0)
const topic = (userId: string, session: string) => `${userId}:${session}`
export const emitReply = (userId: string, session: string) => bus.emit(topic(userId, session))

export function replyView(r: ReplyRow) {
  return { id: r.id, status: r.status, text: r.text, error: r.error, createdAt: r.createdAt, deliveredAt: r.deliveredAt }
}

// Transcribes the stored audio of a reply: 'draft' with the text (the owner reviews it and presses Send), or 'failed' with the reason (the audio stays for a retry).
export async function transcribeReply(db: Db, stt: Stt, reply: ReplyRow): Promise<ReplyRow> {
  db.update(replies).set({ status: 'transcribing', error: null }).where(eq(replies.id, reply.id)).run()
  let patch: Partial<ReplyRow>
  try {
    if (!reply.audioPath || !existsSync(reply.audioPath)) throw new Error('The audio is gone')
    const t0 = Date.now()
    const text = await stt.transcribe(reply.audioPath)
    console.log(`reply ${reply.id}: audio ${statSync(reply.audioPath).size} B, transcribed in ${Date.now() - t0} ms, ${text.length} chars`)
    patch = text ? { status: 'draft', text, error: null } : { status: 'failed', error: 'No speech recognized' }
  } catch (e) {
    console.error('transcription failed:', e instanceof Error ? e.message : e)
    patch = { status: 'failed', error: e instanceof Error ? e.message.slice(0, 300) : 'Transcription failed' }
  }
  const row = db.update(replies).set(patch).where(eq(replies.id, reply.id)).returning().get() ?? reply
  return row
}

type Delivered = { id: string; text: string; messageText: string; createdAt: string }

// Takes every 'new' reply of the session and marks it 'delivered' in one statement, so two pollers never get the same reply.
export function claimReplies(db: Db, userId: string, session: string): Delivered[] {
  const rows = db
    .update(replies)
    .set({ status: 'delivered', deliveredAt: nowIso() })
    .where(and(eq(replies.userId, userId), eq(replies.claudeSession, session), eq(replies.status, 'new')))
    .returning()
    .all()
  if (!rows.length) return []
  const msgs = db
    .select({ id: messages.id, text: messages.text })
    .from(messages)
    .where(
      inArray(
        messages.id,
        rows.flatMap((r) => (r.messageId ? [r.messageId] : [])),
      ),
    )
    .all()
  const textOf = new Map(msgs.map((m) => [m.id, m.text]))
  return rows
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((r) => ({ id: r.id, text: r.text ?? '', messageText: (r.messageId && textOf.get(r.messageId)) || '', createdAt: r.createdAt }))
}

// Long poll: answers at once when something waits, else wakes when a reply becomes 'new', else [] after `waitSec` (or when the caller leaves).
export async function waitReplies(db: Db, userId: string, session: string, waitSec: number, signal?: AbortSignal): Promise<Delivered[]> {
  const first = claimReplies(db, userId, session)
  if (first.length || waitSec <= 0) return first
  return new Promise<Delivered[]>((resolve) => {
    const key = topic(userId, session)
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (rows: Delivered[]) => {
      clearTimeout(timer)
      bus.off(key, onReply)
      signal?.removeEventListener('abort', onAbort)
      resolve(rows)
    }
    const onReply = () => {
      const rows = claimReplies(db, userId, session)
      if (rows.length) finish(rows)
    }
    const onAbort = () => finish([])
    bus.on(key, onReply)
    signal?.addEventListener('abort', onAbort, { once: true })
    // the last look at the database at the deadline
    timer = setTimeout(() => finish(claimReplies(db, userId, session)), Math.min(waitSec, MAX_WAIT_SEC) * 1000)
    // a reply that became 'new' between the first check and the subscription
    onReply()
  })
}

// Hourly: a draft or a reply nobody fetched within a day is 'expired'; audio of replies older than 7 days is deleted.
export function cleanupReplies(db: Db, now = Date.now()) {
  db.update(replies)
    .set({ status: 'expired' })
    .where(and(inArray(replies.status, ['new', 'draft', 'confirm']), lt(replies.createdAt, new Date(now - REPLY_NEW_TTL_MS).toISOString())))
    .run()
  const cutoff = new Date(now - REPLY_AUDIO_TTL_MS).toISOString()
  const old = db
    .select({ audioPath: replies.audioPath })
    .from(replies)
    .where(and(isNotNull(replies.audioPath), lt(replies.createdAt, cutoff)))
    .all()
  for (const r of old) if (r.audioPath) rmSync(r.audioPath, { force: true })
  db.update(replies)
    .set({ audioPath: null })
    .where(and(isNotNull(replies.audioPath), lt(replies.createdAt, cutoff)))
    .run()
}
