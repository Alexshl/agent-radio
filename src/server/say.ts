// Airing a spoken message: shared by POST /api/say (agent key) and "send test to air" (browser).
import { and, eq, gte, isNull, ne, or, sql } from 'drizzle-orm'
import { patchMessage } from './delivery'
import type { FullDeps } from './deps'
import { messages, type users } from './db/schema'
import { HttpError } from './lib/http'
import { newId, nowIso } from './lib/ids'
import { getSetting } from './lib/settings'
import { emitLive } from './live'
import type { StationRow } from './stations'
import { translateForSpeech } from './translate'

type UserRow = typeof users.$inferSelect

// a message that was put on air again from the history (Пульт): hidden from "last messages", not counted into the hourly limit
export const REPLAY_NOTE = 'replay'
// spoken confirmations of routed voice replies ("Sent to X"): hidden like a replay and not counted into the hourly limit
export const ROUTING_NOTE = 'routing'
export const notReplay = or(isNull(messages.note), and(ne(messages.note, REPLAY_NOTE), ne(messages.note, ROUTING_NOTE)))

const SESSION_WORD: Record<string, string> = {
  uk: 'Сесія',
  ru: 'Сессия',
  en: 'Session',
  lv: 'Sesija',
  et: 'Sessioon',
  lt: 'Sesija',
  de: 'Sitzung',
  sv: 'Session',
}

export function spokenText(user: Pick<UserRow, 'lang' | 'speakSession'>, session: string, text: string): string {
  if (!user.speakSession) return text
  return `${SESSION_WORD[user.lang] ?? SESSION_WORD.en} ${session}. ${text}`
}

// The text the voice reads for a stored message (synthesize from the history, replay): the translation kept with it, or, for a message that
// never had a clip (skipped: nobody listened), the translation made now by the same rules as in say, kept for the next time.
export async function speechOfMessage(
  deps: FullDeps,
  user: Pick<UserRow, 'id' | 'lang' | 'speakSession' | 'translateMessages'>,
  m: Pick<typeof messages.$inferSelect, 'id' | 'session' | 'text' | 'spokenText' | 'clipCreatedAt'>,
): Promise<string> {
  let spoken = m.spokenText
  if (spoken === null && m.clipCreatedAt === null && user.translateMessages) {
    spoken = await translateForSpeech(deps, m.text, user.lang, user.id)
    if (spoken !== null) {
      deps.db.update(messages).set({ spokenText: spoken }).where(eq(messages.id, m.id)).run()
      // the caller's row follows (a replay copies it)
      m.spokenText = spoken
    }
  }
  return spokenText(user, m.session, spoken ?? m.text)
}

// The real length of a voice clip (so a long speech is not marked aired too early); null when it cannot be read.
export async function clipSeconds(deps: Pick<FullDeps, 'media'>, clip: string): Promise<number | null> {
  try {
    const d = (await deps.media.probe(clip)).durationSec
    return d > 0 ? Math.ceil(d) : null
  } catch {
    return null
  }
}

export function checkHourlyLimit(deps: FullDeps, userId: string) {
  const limit = getSetting(deps.db, 'messageLimitPerHour')
  if (!limit || limit <= 0) return
  const since = new Date(Date.now() - 3600_000).toISOString()
  const n =
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(messages)
      .where(and(eq(messages.userId, userId), gte(messages.createdAt, since), notReplay))
      .get()?.n ?? 0
  if (n >= limit) throw new HttpError(429, 'user_limit', 'Hourly message limit reached', { 'Retry-After': '600' })
}

// A slow engine (F5-TTS on a CPU) must not hold the agent's HTTP request: after config.sayWaitMs (15 s) the answer is 202 "queued" and the
// clip goes on air when it is ready (if somebody still listens by then).
// With nobody listening right now but somebody seen within the last 180 s (a player reconnecting, an app deploy) the message is held
// ("waiting", 202) and goes on air when the listener is back; after 180 s it is skipped. `id` follows the delivery (GET /api/messages/:id).

export type AirResult = { id: string; status: 'aired' | 'skipped' | 'queued' | 'waiting'; listeners: number }

export async function airMessage(
  deps: FullDeps,
  p: {
    user: UserRow
    station: StationRow
    session: string
    host: string | null
    text: string
    claudeSession?: string | null
    note?: string
  },
): Promise<AirResult> {
  const { db, config, tts, delivery, listeners: tracker } = deps
  const { user, station: st, session, host, text, claudeSession } = p
  if (p.note !== ROUTING_NOTE) checkHourlyLimit(deps, user.id)
  const ls = await tracker.observe(st.id)
  if (ls.listeners === null) throw new HttpError(503, 'engine_unavailable', 'Streaming server is not reachable')
  const listeners = ls.listeners
  const base = {
    id: newId(),
    userId: user.id,
    session,
    host,
    text,
    claudeSession: claudeSession ?? null,
    note: p.note ?? null,
    type: 'voice',
    createdAt: nowIso(),
  }
  if (listeners === 0 && !ls.recentlyListening) {
    db.insert(messages)
      .values({ ...base, status: 'skipped', clipPath: null, reason: 'nobody_listening' })
      .run()
    emitLive(user.id, 'messages')
    return { id: base.id, status: 'skipped', listeners }
  }
  // the user's earlier messages go first (a full queue: 429); the wait for them counts into the sayWaitMs wait like a slow voice
  const turn = deps.sayQueue.enter(user.id)
  const release = turn.release
  // translation (a text in another language than the user's) then the voice; both count into the sayWaitMs wait
  const synth = (async () => {
    await turn.ready
    const translated = user.translateMessages ? await translateForSpeech(deps, text, user.lang, user.id) : null
    const clip = await tts.makeClip({
      text: spokenText(user, session, translated ?? text),
      voice: user.voice,
      lang: user.lang,
      chime: st.chime,
      rate: user.speechRate,
      userId: user.id,
    })
    return { clip, spoken: translated, durationSec: await clipSeconds(deps, clip) }
  })()
  // a failed synthesis hands the turn on at once (otherwise it is released after the delivery)
  synth.catch(release)
  let timer: ReturnType<typeof setTimeout> | undefined
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(() => resolve('slow'), config.sayWaitMs)
  })
  let clip: string
  let spoken: string | null
  let durationSec: number | null
  try {
    const first = await Promise.race([synth, slow])
    clearTimeout(timer)
    if (first === 'slow') {
      db.insert(messages)
        .values({ ...base, status: 'queued', clipPath: null })
        .run()
      emitLive(user.id, 'messages')
      void finishQueued(deps, base.id, st.id, synth).finally(release)
      return { id: base.id, status: 'queued', listeners }
    }
    clip = first.clip
    spoken = first.spoken
    durationSec = first.durationSec
  } catch (e) {
    clearTimeout(timer)
    console.error('say failed:', e instanceof Error ? e.message : e)
    db.insert(messages)
      .values({ ...base, status: 'failed', reason: 'tts_failed' })
      .run()
    emitLive(user.id, 'messages')
    release()
    throw new HttpError(502, 'tts_failed', 'Could not synthesize or play the message')
  }
  db.insert(messages)
    .values({ ...base, status: 'waiting', clipPath: clip, spokenText: spoken, durationSec, clipCreatedAt: nowIso() })
    .run()
  emitLive(user.id, 'messages')
  try {
    const status = await delivery.offer(base.id, st.id)
    return { id: base.id, status: status === 'onair' ? 'aired' : status, listeners }
  } catch (e) {
    console.error('say failed:', e instanceof Error ? e.message : e)
    patchMessage(db, base.id, { status: 'failed', reason: 'push_failed' })
    throw new HttpError(502, 'tts_failed', 'Could not synthesize or play the message')
  } finally {
    release()
  }
}

// The clip of a queued message is ready (or failed): air it when somebody listens (or hold it for a reconnecting listener).
async function finishQueued(
  deps: FullDeps,
  id: string,
  stationId: string,
  synth: Promise<{ clip: string; spoken: string | null; durationSec: number | null }>,
) {
  const { db, delivery } = deps
  try {
    const { clip, spoken, durationSec } = await synth
    patchMessage(db, id, { status: 'waiting', clipPath: clip, spokenText: spoken, durationSec, clipCreatedAt: nowIso() })
    await delivery.offer(id, stationId)
  } catch (e) {
    console.error('queued say failed:', e instanceof Error ? e.message : e)
    patchMessage(db, id, { status: 'failed', reason: 'tts_failed' })
  }
}
