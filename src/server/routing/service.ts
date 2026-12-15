// The thin wrapper around the router core: gathers candidates from the database, routes a transcribed reply, stores the decision and the journal.
import { createHash } from 'node:crypto'
import { and, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm'
import type { Db } from '../db/client'
import { messages, replies, routeLog } from '../db/schema'
import { newId, nowIso } from '../lib/ids'
import { getSetting } from '../lib/settings'
import { notReplay } from '../say'
import { getAdapter } from './adapters'
import type { Classifier } from './classifier'
import { DEFAULT_THRESHOLD, isConfident, route } from './router'
import type { Candidate, RouteOutput, Source } from './types'

export const CANDIDATE_WINDOW_MS = 24 * 3600_000
export const MAX_HISTORY = 10
const HISTORY_CHARS = 500

const QUESTION_TAIL = /(?:shall I|should I|do you want|хочеш|хочешь|хотите|стоит ли|продовжити|продолжить)/i
// spoken summaries ask without a question mark: "Нужно ваше подтверждение", "Жду твоего слова", "Выберите, с чего начать"
const ASKS =
  /(?:нуж(?:но|ен|на|ны)|жду|потріб(?:но|ен|на|ні)|чекаю)(?:\s+(?:на|от|від))?\s+(?:ваш|тво|вас|тебя|тебе)|выбери|вибер|подтверди|підтверд|утверди|затверд|(?:need|waiting for) your|please (?:confirm|choose|approve)/i
export const looksLikeQuestion = (t: string) => {
  const s = t.trim()
  return /\?[\s"'»)]*$/.test(s) || QUESTION_TAIL.test(s.slice(-120)) || ASKS.test(s.slice(-200))
}

// Claude Code sessions that sent messages in the last 24 hours, the freshest first, each with its recent dialog (the replies of the user included).
export function candidates(db: Db, userId: string, now = Date.now()): Candidate[] {
  const since = new Date(now - CANDIDATE_WINDOW_MS).toISOString()
  const rows = db
    .select({ cs: messages.claudeSession, session: messages.session, host: messages.host, text: messages.text, at: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.userId, userId), isNotNull(messages.claudeSession), gte(messages.createdAt, since), notReplay))
    .orderBy(desc(messages.createdAt))
    .limit(1000)
    .all()
  const by = new Map<string, Candidate>()
  for (const r of rows) {
    const id = r.cs as string
    const c = by.get(id)
    if (!c) {
      by.set(id, {
        id,
        label: r.session,
        host: r.host,
        lastAt: r.at,
        history: [{ from: 'session', at: r.at, text: r.text.slice(0, HISTORY_CHARS) }],
        lastIsQuestion: looksLikeQuestion(r.text),
      })
    } else if (c.history.length < MAX_HISTORY) c.history.push({ from: 'session', at: r.at, text: r.text.slice(0, HISTORY_CHARS) })
  }
  const answers = db
    .select({ cs: replies.claudeSession, text: replies.text, at: replies.createdAt })
    .from(replies)
    .where(
      and(
        eq(replies.userId, userId),
        isNotNull(replies.claudeSession),
        isNotNull(replies.text),
        inArray(replies.status, ['new', 'delivered']),
        gte(replies.createdAt, since),
      ),
    )
    .orderBy(desc(replies.createdAt))
    .limit(200)
    .all()
  for (const r of answers) {
    const c = by.get(r.cs as string)
    if (!c) continue
    c.history.push({ from: 'user', at: r.at, text: (r.text as string).slice(0, HISTORY_CHARS) })
    // an answered question is not open any more
    if (r.at > c.lastAt) c.lastIsQuestion = false
  }
  for (const c of by.values()) c.history = c.history.sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_HISTORY)
  return [...by.values()]
}

// An opaque key of a candidate for the browser (the session id itself is never sent there)
export const candidateKey = (userId: string, id: string) => createHash('sha256').update(`${userId}:${id}`).digest('hex').slice(0, 12)

export const routingThreshold = (db: Db) => {
  const t = getSetting(db, 'routing.threshold')
  return typeof t === 'number' && t >= 0 && t <= 1 ? t : DEFAULT_THRESHOLD
}

const WAITING = ['draft', 'confirm']

export interface RoutedReply {
  // gone = cancelled or expired while the model was thinking
  status: 'new' | 'confirm' | 'draft' | 'gone'
  out: RouteOutput
  cands: Candidate[]
}

// Routes the transcribed reply: delivers it when confident, else asks for a confirmation (a proposal) or leaves a draft (no candidates / no idea).
export async function routeReply(
  db: Db,
  p: { userId: string; replyId: string; text: string; source: Source; classify?: Classifier; now?: number },
): Promise<RoutedReply> {
  const cands = candidates(db, p.userId, p.now)
  const out = await route({ text: p.text, source: p.source, candidates: cands }, p.classify)
  const threshold = routingThreshold(db)
  let status: RoutedReply['status']
  if (isConfident(out, threshold)) {
    status = 'new'
    const ok = getAdapter('claude')?.deliver({
      db,
      userId: p.userId,
      replyId: p.replyId,
      text: out.text,
      address: { channel: 'claude', id: out.target as string },
      method: out.method,
      confidence: out.confidence,
      reason: out.reason,
    })
    if (!ok) return { status: 'gone', out, cands }
  } else if (out.target) {
    status = 'confirm'
    const upd = db
      .update(replies)
      .set({
        status,
        text: out.text,
        routeTarget: out.target,
        routeMethod: out.method,
        routeConfidence: out.confidence,
        routeReason: out.reason,
      })
      .where(and(eq(replies.id, p.replyId), inArray(replies.status, WAITING)))
      .returning({ id: replies.id })
      .get()
    if (!upd) return { status: 'gone', out, cands }
  } else {
    status = 'draft'
    const upd = db
      .update(replies)
      .set({ status, routeMethod: cands.length ? out.method : 'manual', routeConfidence: out.confidence, routeReason: out.reason })
      .where(and(eq(replies.id, p.replyId), inArray(replies.status, WAITING)))
      .returning({ id: replies.id })
      .get()
    if (!upd) return { status: 'gone', out, cands }
  }
  db.insert(routeLog)
    .values({
      id: newId(),
      userId: p.userId,
      replyId: p.replyId,
      text: p.text,
      candidates: JSON.stringify(cands.map((c) => ({ id: c.id, label: c.label, host: c.host }))),
      target: out.target,
      confidence: out.confidence,
      method: out.method,
      createdAt: nowIso(),
    })
    .run()
  return { status, out, cands }
}

// The owner confirmed the proposal (target undefined) or picked another session (key from candidateKey). Null = nothing to confirm.
export function confirmReply(
  db: Db,
  userId: string,
  replyId: string,
  key?: string,
): { label: string; changed: boolean } | { error: 'not_waiting' | 'no_target' | 'unknown_target' } {
  const row = db
    .select()
    .from(replies)
    .where(and(eq(replies.id, replyId), eq(replies.userId, userId)))
    .get()
  if (!row || !['confirm', 'draft'].includes(row.status) || row.messageId) return { error: 'not_waiting' }
  const cands = candidates(db, userId)
  const proposed = row.routeTarget
  const chosen = key ? cands.find((c) => candidateKey(userId, c.id) === key) : cands.find((c) => c.id === proposed)
  if (!chosen) return { error: key ? 'unknown_target' : 'no_target' }
  const changed = chosen.id !== proposed
  if (!row.text) return { error: 'no_target' }
  const ok = getAdapter('claude')?.deliver({
    db,
    userId,
    replyId,
    text: row.text,
    address: { channel: 'claude', id: chosen.id },
    method: changed ? 'manual' : (row.routeMethod ?? 'manual'),
    confidence: changed ? 1 : (row.routeConfidence ?? 1),
    reason: changed ? 'picked by the owner' : (row.routeReason ?? ''),
  })
  if (!ok) return { error: 'not_waiting' }
  const log = db
    .select({ id: routeLog.id })
    .from(routeLog)
    .where(eq(routeLog.replyId, replyId))
    .orderBy(desc(routeLog.createdAt))
    .limit(1)
    .get()
  if (log) db.update(routeLog).set({ correctedTo: chosen.id }).where(eq(routeLog.id, log.id)).run()
  return { label: chosen.label, changed }
}
