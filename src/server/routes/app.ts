// The signed-in user's API (cookie session): /api/app/*
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import { and, desc, eq, gte, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { messages, presets, replies, stations, tracks, users } from '../db/schema'
import { visibleToUsers } from '../presets-health'
import type { FullDeps } from '../deps'
import type { AppEnv } from '../env'
import { SUMMARY_LANGS } from '../lang'
import { createApiKey, listApiKeys, revokeApiKey } from '../lib/api-keys'
import { controlTokenInfo, issueControlToken, revokeControlToken } from '../lib/control-token'
import { csrfGuard, requireSession } from '../lib/auth'
import { DIAG_MAX_BODY, appendDiag, diagBody, tailDiag } from '../lib/diag'
import { SecretStore, getAppSecret } from '../lib/secrets'
import { RateLimiter } from '../lib/rate-limit'
import { HttpError, badRequest, notFound } from '../lib/http'
import { newId, nowIso, randomToken } from '../lib/ids'
import { serveFile } from '../lib/serve-file'
import { getSetting } from '../lib/settings'
import { createPlaylist, deletePlaylist, getPlaylist, listPlaylists, playlistBody, updatePlaylist } from '../playlists'
import { applyLearnMode, closeOpenPlays, learnAvailable, learnView, setSkip } from '../learn/plays'
import { learnArchive, learnNow, learnSong } from '../learn/view'
import { emitReply, type ReplyRow, replyView, transcribeReply } from '../replies'
import { llmClassifier } from '../routing/classifier'
import { announceText } from '../routing/phrases'
import { candidateKey, confirmReply, routeReply } from '../routing/service'
import { replayBody, replayMessages } from '../replay'
import { emitLive, liveBus } from '../live'
import { airMessage, clipSeconds, notReplay, ROUTING_NOTE, speechOfMessage } from '../say'
import { skipNext, skipPrevious } from '../skip'
import { changeSource } from '../source'
import { createPron, deletePron, listPron, pronBody, pronPatch, pronView, updatePron } from '../tts/pronunciation-store'
import { assertDiskFree, assertMayUpload, assertQuota, INCOMING_DIR, ingestFile, UPLOAD_EXT, UPLOAD_MAX_MB, uploadPolicy } from '../uploads'
import { checkReachable } from './admin'
import { declaredBytes, receiveUpload } from './api'
import { voiceRoutes } from './voice'
import {
  type StationRow,
  levelFields,
  RATE_RANGE,
  levelsSchema,
  parseSource,
  sourceSchema,
  stationOfUser,
  setStationMusic,
  withStationLock,
} from '../stations'

export const MAX_KEYS_PER_USER = 20
const LIVE_HEARTBEAT_MS = 20_000
export const MAX_PRONUNCIATIONS = 500
const pagingQuery = z.object({
  dir: z.string().max(500).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
})

const settingsBody = z.object({
  voice: z.string().max(200).nullable().optional(),
  lang: z.enum(SUMMARY_LANGS).optional(),
  speakSession: z.boolean().optional(),
  translateMessages: z.boolean().optional(),
  waitVoiceReply: z.boolean().optional(),
  chime: z.boolean().optional(),
  musicOn: z.boolean().optional(),
  duckDb: z.number().min(0).max(40).optional(),
  ...levelsSchema.shape,
  speechRate: z.number().min(RATE_RANGE.min).max(RATE_RANGE.max).optional(),
  learnMode: z.boolean().optional(),
  learnEvery: z.number().int().min(1).max(3).optional(),
})

export function listenLinks(config: FullDeps['config'], st: StationRow) {
  const q = `k=${st.listenToken}`
  return {
    listenUrl: `${config.publicUrl}/stream/${st.id}.mp3?${q}`,
    listenLoUrl: `${config.publicUrl}/stream/${st.id}-lo.aac?${q}`,
    m3uUrl: `${config.publicUrl}/stream/${st.id}.m3u?${q}`,
    // same-origin URL for the in-browser player
    webStreamPath: `/stream/${st.id}.mp3?${q}`,
    // the light stream (AAC, for a weak connection): the same token, see docs/stream-quality.md
    webStreamLoPath: `/stream/${st.id}-lo.aac?${q}`,
  }
}

export function appRoutes(deps: FullDeps) {
  const { db, config, engine, icecast, registry, library, airing } = deps
  const r = new Hono<AppEnv>()
  r.use('*', csrfGuard(config))
  r.use('*', requireSession(db))

  const stationOf = (userId: string) => {
    const st = stationOfUser(db, userId)
    if (!st) throw new HttpError(404, 'no_station', 'No station for this user')
    return st
  }

  const messageView = (m: typeof messages.$inferSelect) => ({
    id: m.id,
    session: m.session,
    host: m.host,
    text: m.text,
    spokenText: m.spokenText,
    status: m.status,
    type: m.type,
    durationSec: m.durationSec,
    hasClip: !!m.clipPath && existsSync(m.clipPath),
    note: m.note,
    reason: m.reason,
    // a voice reply can be dictated (the Claude Code session id itself stays on the server)
    canReply: !!m.claudeSession,
    createdAt: m.createdAt,
  })

  // ---- live updates (Server-Sent Events): invalidation hints of the signed-in user only ----
  r.get('/events', (c) => {
    const userId = c.get('user').id
    const enc = new TextEncoder()
    let cleanup = () => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (s: string) => {
          try {
            controller.enqueue(enc.encode(s))
          } catch {
            cleanup()
          }
        }
        const off = liveBus.subscribe(userId, (topic) => send(`event: ${topic}\ndata: {}\n\n`))
        if (!off) {
          controller.close()
          return
        }
        const beat = setInterval(() => send(': ping\n\n'), LIVE_HEARTBEAT_MS)
        cleanup = () => {
          clearInterval(beat)
          off()
          c.req.raw.signal.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
        c.req.raw.signal.addEventListener('abort', cleanup)
        send('retry: 3000\n\n: connected\n\n')
      },
      cancel() {
        cleanup()
      },
    })
    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      },
    })
  })

  // ---- radio ("Моё радио") ----

  r.get('/radio', async (c) => {
    const user = c.get('user')
    const st = stationOf(user.id)
    const keys = listApiKeys(db, user.id).filter((k) => !k.revokedAt)
    const lastKey = [...keys].filter((k) => k.lastUsedAt).sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))[0]
    const last = db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), notReplay))
      .orderBy(desc(messages.createdAt))
      .limit(10)
      .all()
    return c.json({
      user: { name: user.name, email: user.email, role: user.role },
      station: {
        id: st.id,
        source: parseSource(st.source),
        duckDb: st.duckDb,
        ...levelFields(st),
        chime: st.chime,
        musicOn: st.musicOn,
        ...listenLinks(config, st),
      },
      settings: {
        voice: user.voice,
        lang: user.lang,
        speakSession: user.speakSession,
        translateMessages: user.translateMessages,
        waitVoiceReply: user.waitVoiceReply,
        speechRate: user.speechRate,
      },
      learn: learnView(db, user, deps.llm),
      allowOwnUrls: user.role === 'admin' || getSetting(db, 'allowOwnUrls'),
      defaultVoice: registry.defaultVoiceKey(user.lang),
      presets: db.select().from(presets).orderBy(presets.position).all().filter(visibleToUsers),
      playlists: listPlaylists(db, user.id),
      voices: registry.availableVoices(),
      messages: last.map(messageView),
      keys: { count: keys.length, lastUsedAt: lastKey?.lastUsedAt ?? null, lastName: lastKey?.name ?? null },
    })
  })

  // polled while the page is open
  r.get('/live', async (c) => {
    const st = stationOf(c.get('user').id)
    const [up, listeners, title] = await Promise.all([icecast.isUp(st.id), icecast.listeners(st.id), icecast.title?.(st.id) ?? null])
    const file = airing.current(st.id)
    return c.json({
      up: up === true,
      listeners: (listeners ?? 0) + deps.devices.count(st.userId),
      title: file ? file.title : title,
      file: !!file,
    })
  })

  r.put('/station/source', async (c) => {
    const user = c.get('user')
    const parsed = sourceSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw badRequest('invalid_body', 'Invalid source')
    await changeSource(deps, user, stationOf(user.id), parsed.data)
    return c.json({ ok: true, source: parsed.data })
  })

  // next / previous song of the music source (409 not_skippable for a relay or silence, 409 no_history)
  r.post('/station/next', async (c) => {
    await skipNext(deps, stationOf(c.get('user').id))
    return c.json({ ok: true })
  })

  r.post('/station/previous', async (c) => {
    await skipPrevious(deps, stationOf(c.get('user').id))
    return c.json({ ok: true })
  })

  // "Проверить ссылку": ok / blocked / down only (no timing). Same address checks and the same "own URLs" rule as setting the source.
  r.post('/check-url', async (c) => {
    const user = c.get('user')
    deps.checkLimiter.check(user.id)
    const body = z.object({ url: z.string().max(2000) }).safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body')
    const isPreset = !!db.select().from(presets).where(eq(presets.url, body.data.url)).get()
    if (!isPreset && user.role !== 'admin' && !getSetting(db, 'allowOwnUrls')) {
      throw new HttpError(403, 'own_urls_disabled', 'Own stream links are switched off by the administrator')
    }
    const r = await checkReachable(body.data.url, { resolver: deps.resolver, transport: deps.transport })
    return c.json({ status: r.status === 'slow' ? 'ok' : r.status })
  })

  r.post('/station/regenerate', (c) => {
    const st = stationOf(c.get('user').id)
    const listenToken = randomToken(24)
    db.update(stations).set({ listenToken, updatedAt: nowIso() }).where(eq(stations.id, st.id)).run()
    // the old link must stop working now: current listeners are cut (best effort), a reconnect with the old token is refused by stream-auth
    void icecast.killListeners?.(st.id)?.catch(() => {})
    emitLive(st.userId, 'station')
    return c.json(listenLinks(config, { ...st, listenToken }))
  })

  r.patch('/settings', async (c) => {
    const user = c.get('user')
    const body = settingsBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body')
    const b = body.data
    const st = stationOf(user.id)
    if (b.voice !== undefined && b.voice !== null) {
      const v = registry.findVoice(b.voice)
      if (!v || !registry.availableVoices().some((x) => x.key === b.voice))
        throw badRequest('voice_unavailable', 'This voice is not available')
    }
    const userSet: Partial<typeof users.$inferInsert> = {}
    if (b.learnEvery !== undefined) userSet.learnEvery = b.learnEvery
    if (b.learnMode !== undefined && b.learnMode !== !!user.learnMode) {
      if (b.learnMode && !learnAvailable(db, user.id))
        throw badRequest('learn_unavailable', 'Learn mode needs one of your own playlists as the source')
      // the flag is stored, the source re-applied, and the flag reverted when the engine refuses
      db.update(users)
        .set({ learnMode: b.learnMode ? 1 : 0, updatedAt: nowIso() })
        .where(eq(users.id, user.id))
        .run()
      try {
        await applyLearnMode(deps, stationOf(user.id), b.learnMode)
      } catch (e) {
        db.update(users).set({ learnMode: user.learnMode, updatedAt: nowIso() }).where(eq(users.id, user.id)).run()
        console.error('learn mode switch failed:', e instanceof Error ? e.message : e)
        throw new HttpError(503, 'engine_unavailable', 'Engine did not accept the change')
      }
    }
    if (b.voice !== undefined) userSet.voice = b.voice
    if (b.lang) userSet.lang = b.lang
    if (b.speakSession !== undefined) userSet.speakSession = b.speakSession
    if (b.translateMessages !== undefined) userSet.translateMessages = b.translateMessages
    if (b.waitVoiceReply !== undefined) userSet.waitVoiceReply = b.waitVoiceReply
    if (b.speechRate !== undefined) userSet.speechRate = b.speechRate
    if (Object.keys(userSet).length)
      db.update(users)
        .set({ ...userSet, updatedAt: nowIso() })
        .where(eq(users.id, user.id))
        .run()
    const stSet: Partial<typeof stations.$inferInsert> = {}
    if (b.musicOn !== undefined && b.musicOn !== st.musicOn) {
      try {
        await setStationMusic(db, config, engine, st, b.musicOn)
      } catch (e) {
        console.error('set music failed:', e instanceof Error ? e.message : e)
        throw new HttpError(503, 'engine_unavailable', 'Engine did not accept the change')
      }
      if (!b.musicOn) closeOpenPlays(db, st.id)
    }
    if (b.chime !== undefined) stSet.chime = b.chime
    if (b.duckDb !== undefined) {
      try {
        const duck = b.duckDb
        await withStationLock(st.id, () => engine.setDuck(st.id, duck))
      } catch (e) {
        console.error('set duck failed:', e instanceof Error ? e.message : e)
        throw new HttpError(503, 'engine_unavailable', 'Engine did not accept the change')
      }
      stSet.duckDb = b.duckDb
    }
    const lv: Partial<Record<'musicGainDb' | 'voiceGainDb' | 'trackGainDb', number>> = {}
    for (const k of ['musicGainDb', 'voiceGainDb', 'trackGainDb'] as const) if (b[k] !== undefined) lv[k] = b[k]
    if (Object.keys(lv).length) {
      try {
        await withStationLock(st.id, () =>
          engine.setLevels(st.id, {
            musicDb: lv.musicGainDb,
            voiceDb: lv.voiceGainDb,
            trackDb: lv.trackGainDb,
          }),
        )
      } catch (e) {
        console.error('set levels failed:', e instanceof Error ? e.message : e)
        throw new HttpError(503, 'engine_unavailable', 'Engine did not accept the change')
      }
      Object.assign(stSet, lv)
    }
    if (Object.keys(stSet).length)
      db.update(stations)
        .set({ ...stSet, updatedAt: nowIso() })
        .where(eq(stations.id, st.id))
        .run()
    emitLive(user.id, 'station', 'learn')
    return c.json({ ok: true })
  })

  // "I know this song / not interesting": the song is queued without an intro and is not counted for the every-N counter
  r.put('/learn/songs/:trackId/skip', async (c) => {
    const body = z.object({ skip: z.boolean() }).safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {skip}')
    const trackId = c.req.param('trackId')
    // the library is shared: every track in it is reachable for every user
    if (!db.select({ id: tracks.id }).from(tracks).where(eq(tracks.id, trackId)).get()) throw notFound('Track not found')
    setSkip(db, c.get('user').id, trackId, body.data.skip)
    return c.json({ ok: true, skip: body.data.skip })
  })

  // the song on air with its lyrics and notes (the player panel polls it)
  r.get('/learn/now', (c) => c.json(learnNow(db, c.get('user'))))

  // the songs this user has heard in learn mode
  r.get('/learn/archive', (c) => {
    const q = z
      .object({ cursor: z.string().max(12).optional(), q: z.string().max(200).optional(), lang: z.string().max(12).optional() })
      .safeParse(c.req.query())
    if (!q.success) throw badRequest('invalid_query', 'Invalid query')
    return c.json(learnArchive(db, c.get('user'), q.data))
  })

  r.get('/learn/songs/:trackId', (c) => {
    const song = learnSong(db, c.get('user'), c.req.param('trackId'))
    if (!song) throw notFound('Song not found')
    return c.json(song)
  })

  r.post('/test', async (c) => {
    const user = c.get('user')
    const texts: Record<string, string> = {
      uk: 'Це перевірка ефіру. Якщо ви це чуєте — все працює.',
      ru: 'Это проверка эфира. Если вы это слышите, всё работает.',
      en: 'This is an on-air test. If you hear it, everything works.',
      lv: 'Šī ir ēfira pārbaude. Ja to dzirdat, viss darbojas.',
      et: 'See on eetri test. Kui seda kuulete, siis kõik töötab.',
      lt: 'Tai eterio patikra. Jei tai girdite, viskas veikia.',
      de: 'Das ist ein Sendetest. Wenn Sie das hören, funktioniert alles.',
      sv: 'Det här är ett sändningstest. Om du hör det fungerar allt.',
    }
    const text = texts[user.lang] ?? texts.en ?? ''
    const res = await airMessage(deps, { user, station: stationOf(user.id), session: 'test', host: 'browser', text })
    return c.json(res)
  })

  // ---- agent keys ----

  r.get('/keys', (c) => c.json({ keys: listApiKeys(db, c.get('user').id) }))

  r.post('/keys', async (c) => {
    if (listApiKeys(db, c.get('user').id).filter((k) => !k.revokedAt).length >= MAX_KEYS_PER_USER) {
      throw badRequest('key_limit', `At most ${MAX_KEYS_PER_USER} active keys per user: revoke one first`)
    }
    const body = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {name}')
    const { key, token } = await createApiKey(db, { userId: c.get('user').id, name: body.data.name })
    return c.json({ key, token }, 201)
  })

  r.delete('/keys/:id', (c) => {
    if (!revokeApiKey(db, c.req.param('id'), c.get('user').id)) throw notFound('Key not found')
    return c.json({ ok: true })
  })

  // ---- control token ("Быстрые команды"): the hash authenticates, the secret is also kept encrypted (SecretStore) so the links can be shown again ----

  const controlSecrets = new SecretStore(db, () => getAppSecret(config))
  const controlSecretName = (userId: string) => `control-token:${userId}`

  r.get('/control-token', (c) => c.json({ token: controlTokenInfo(db, c.get('user').id) }))

  r.post('/control-token', async (c) => {
    const userId = c.get('user').id
    const { token, info } = await issueControlToken(db, userId)
    await controlSecrets.put(controlSecretName(userId), token)
    return c.json({ secret: token, token: info }, 201)
  })

  r.post('/control-token/reveal', async (c) => {
    const userId = c.get('user').id
    const secret = controlTokenInfo(db, userId) ? await controlSecrets.get(controlSecretName(userId)) : null
    if (!secret) throw notFound('No control token')
    c.header('Cache-Control', 'no-store')
    return c.json({ secret })
  })

  r.delete('/control-token', (c) => {
    const userId = c.get('user').id
    controlSecrets.delete(controlSecretName(userId))
    if (!revokeControlToken(db, userId)) throw notFound('No control token')
    return c.json({ ok: true })
  })

  r.get('/connect', (c) => c.json({ publicUrl: config.publicUrl }))

  // ---- library ----

  r.get('/library/status', (c) =>
    c.json({
      total: library.count(),
      totalSize: library.totalSize(),
      scanning: library.scanning,
      lastScan: library.last,
      upload: uploadPolicy(deps, c.get('user')),
    }),
  )

  // One audio file per request (multipart: file). The browser sends several files one after another and shows the progress of each.
  r.post('/library/upload', async (c) => {
    const user = c.get('user')
    assertMayUpload(deps, user)
    const declared = Number(c.req.header('content-length') ?? 0)
    if (declared > 0) assertQuota(deps, user, declared)
    // one upload / conversion per user at a time
    const release = deps.uploadLock.acquire(user.id)
    try {
      const up = await receiveUpload(c.req.raw, join(config.musicDir, INCOMING_DIR), UPLOAD_MAX_MB * 1024 * 1024, UPLOAD_EXT)
      return c.json({ track: await ingestFile(deps, user, up.file, up.filename) }, 201)
    } finally {
      release()
    }
  })
  r.get('/library/folders', (c) => c.json({ folders: library.folders(), total: library.count() }))
  r.get('/library/tracks', (c) => {
    const q = pagingQuery.safeParse(c.req.query())
    if (!q.success) throw badRequest('invalid_query', 'Invalid limit / offset')
    return c.json(library.search(q.data))
  })
  // All tracks of a folder (recursive) or search, for adding a whole folder to a playlist (capped at 5000)
  r.get('/library/track-ids', (c) => {
    const q = pagingQuery.pick({ dir: true, q: true }).safeParse(c.req.query())
    if (!q.success) throw badRequest('invalid_query')
    return c.json(library.matching(q.data))
  })
  r.get('/library/tracks/:id/audio', (c) => serveFile(c, library.fileOf(c.req.param('id')).file))

  // ---- playlists ----

  r.get('/playlists', (c) => c.json({ playlists: listPlaylists(db, c.get('user').id) }))
  r.get('/playlists/:id', (c) => c.json(getPlaylist(db, c.get('user').id, c.req.param('id'))))

  const parsePlaylist = async (c: { req: { json(): Promise<unknown> } }) => {
    const body = playlistBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {name, orderMode, trackIds}')
    return body.data
  }

  r.post('/playlists', async (c) => c.json(createPlaylist(db, c.get('user').id, await parsePlaylist(c)), 201))

  r.put('/playlists/:id', async (c) => {
    const user = c.get('user')
    const id = c.req.param('id')
    const pl = updatePlaylist(db, user.id, id, await parsePlaylist(c))
    // a playlist that is on air right now: the engine gets the new list
    const st = stationOf(user.id)
    const src = parseSource(st.source)
    if (src.type === 'userplaylist' && src.playlistId === id)
      await changeSource(deps, user, st, src).catch((e) => console.error('playlist re-apply failed:', e))
    return c.json(pl)
  })

  r.delete('/playlists/:id', async (c) => {
    const user = c.get('user')
    const id = c.req.param('id')
    deletePlaylist(db, user.id, id)
    const st = stationOf(user.id)
    const src = parseSource(st.source)
    if (src.type === 'userplaylist' && src.playlistId === id) await changeSource(deps, user, st, { type: 'silence' })
    return c.json({ ok: true })
  })

  // ---- history ----

  r.get('/history', (c) => {
    const user = c.get('user')
    const since = new Date(Date.now() - config.messageRetentionMs).toISOString()
    const rows = db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, user.id), gte(messages.createdAt, since)))
      .orderBy(desc(messages.createdAt))
      .limit(1000)
      .all()
    return c.json({ messages: rows.map(messageView), retentionDays: Math.round(config.messageRetentionMs / 86400_000) })
  })

  const ownMessage = (userId: string, id: string) => {
    const m = db
      .select()
      .from(messages)
      .where(and(eq(messages.id, id), eq(messages.userId, userId)))
      .get()
    if (!m) throw notFound('Message not found')
    return m
  }

  r.get('/history/:id/audio', (c) => {
    const m = ownMessage(c.get('user').id, c.req.param('id'))
    if (!m.clipPath) throw notFound('No audio stored for this message')
    return serveFile(c, m.clipPath)
  })

  // A message nobody heard (or whose clip failed) is synthesized now with the user's current voice, so it can be played in the browser.
  r.post('/history/:id/synthesize', async (c) => {
    const user = c.get('user')
    const m = ownMessage(user.id, c.req.param('id'))
    if (m.type !== 'voice') throw badRequest('not_voice', 'Only spoken messages can be synthesized')
    if (m.clipPath && existsSync(m.clipPath)) return c.json({ ok: true })
    const text = await speechOfMessage(deps, user, m)
    try {
      const clip = await deps.tts.makeClip({
        text,
        voice: user.voice,
        lang: user.lang,
        chime: false,
        rate: user.speechRate,
        userId: user.id,
      })
      db.update(messages)
        .set({ clipPath: clip, clipCreatedAt: nowIso(), durationSec: m.durationSec ?? (await clipSeconds(deps, clip)) })
        .where(eq(messages.id, m.id))
        .run()
      emitLive(user.id, 'messages')
    } catch (e) {
      console.error('synthesize failed:', e instanceof Error ? e.message : e)
      throw new HttpError(502, 'tts_failed', 'Could not synthesize the message')
    }
    return c.json({ ok: true })
  })

  // ---- voice replies to a Claude Code session: dictate, transcribe (whisper), edit; the session fetches it (GET /api/replies) ----
  const REPLY_EXT = new Set(['.webm', '.mp4', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.mp3'])
  const REPLY_MAX_BYTES = 10 * 1024 * 1024

  const ownReply = (userId: string, id: string) => {
    const row = db
      .select()
      .from(replies)
      .where(and(eq(replies.id, id), eq(replies.userId, userId)))
      .get()
    if (!row) throw notFound('Reply not found')
    return row
  }

  r.post('/messages/:id/reply', async (c) => {
    const user = c.get('user')
    const m = ownMessage(user.id, c.req.param('id'))
    if (!m.claudeSession) throw new HttpError(409, 'no_reply_target', 'This message did not come from a Claude Code session')
    if (!deps.stt.available) throw new HttpError(503, 'stt_unavailable', 'Speech recognition is not configured')
    deps.replyLimiter.check(user.id)
    assertDiskFree(config.dataDir, declaredBytes(c.req.raw))
    const up = await receiveUpload(c.req.raw, join(config.dataDir, 'replies'), REPLY_MAX_BYTES, REPLY_EXT, 'audio')
    const id = newId()
    // the upload stays as the stored audio (a failed transcription can be retried)
    const audioPath = join(config.dataDir, 'replies', `${id}${extname(up.file)}`)
    try {
      renameSync(up.file, audioPath)
    } catch {
      rmSync(up.file, { force: true })
      throw new HttpError(500, 'store_failed', 'Could not store the audio')
    }
    const created = db
      .insert(replies)
      .values({
        id,
        userId: user.id,
        messageId: m.id,
        claudeSession: m.claudeSession,
        audioPath,
        status: 'transcribing',
        createdAt: nowIso(),
      })
      .returning()
      .get()
    const row = await transcribeReply(db, deps.stt, created)
    return c.json({ id: row.id, status: row.status, text: row.text, error: row.error })
  })

  // transcribes a routed reply (no message) and routes it; the answer has the routed shape whatever the outcome
  const transcribeAndRoute = async (user: typeof users.$inferSelect, reply: ReplyRow) => {
    const row = await transcribeReply(db, deps.stt, reply)
    if (row.status !== 'draft' || !row.text) return { id: row.id, status: row.status, text: row.text, error: row.error }
    const res = await routeReply(db, {
      userId: user.id,
      replyId: row.id,
      text: row.text,
      source: { client: 'web', via: 'button' },
      classify: deps.llm.configured() ? llmClassifier(deps.llm, user.id) : undefined,
    })
    // cancelled or expired while the model was thinking: it stays so
    if (res.status === 'gone') return { id: row.id, status: 'cancelled', text: row.text, error: null }
    const label = (id: string | null) => res.cands.find((x) => x.id === id)?.label ?? null
    const alternatives = res.cands.map((x) => ({ key: candidateKey(user.id, x.id), label: x.label, host: x.host }))
    const target = label(res.out.target)
    const text = res.status === 'draft' ? row.text : res.out.text
    if (getSetting(db, 'routing.speak') && target && res.status !== 'draft') {
      const phrase = announceText(user.lang, res.status === 'new' ? 'sent' : 'confirm', target)
      void airMessage(deps, {
        user: { ...user, speakSession: false },
        station: stationOf(user.id),
        session: 'routing',
        host: null,
        text: phrase,
        note: ROUTING_NOTE,
      }).catch(() => {})
    }
    return {
      id: row.id,
      status: res.status,
      text,
      target,
      targetKey: res.out.target ? candidateKey(user.id, res.out.target) : null,
      method: res.out.method,
      confidence: res.out.confidence,
      reason: res.out.reason,
      alternatives,
    }
  }

  // One button "Ответить": the audio has no message; the router picks the session (explicit name, the only session, the LLM) or asks.
  r.post('/replies', async (c) => {
    const user = c.get('user')
    if (!deps.stt.available) throw new HttpError(503, 'stt_unavailable', 'Speech recognition is not configured')
    deps.replyLimiter.check(user.id)
    assertDiskFree(config.dataDir, declaredBytes(c.req.raw))
    const up = await receiveUpload(c.req.raw, join(config.dataDir, 'replies'), REPLY_MAX_BYTES, REPLY_EXT, 'audio')
    const id = newId()
    const audioPath = join(config.dataDir, 'replies', `${id}${extname(up.file)}`)
    try {
      renameSync(up.file, audioPath)
    } catch {
      rmSync(up.file, { force: true })
      throw new HttpError(500, 'store_failed', 'Could not store the audio')
    }
    const created = db
      .insert(replies)
      .values({ id, userId: user.id, messageId: null, claudeSession: null, audioPath, status: 'transcribing', createdAt: nowIso() })
      .returning()
      .get()
    return c.json(await transcribeAndRoute(user, created))
  })

  // the owner confirms the proposed session (no body) or picks another one ({target: key from the list})
  r.post('/replies/:id/confirm', async (c) => {
    const user = c.get('user')
    ownReply(user.id, c.req.param('id'))
    const parsed = z.object({ target: z.string().min(1).max(64).optional() }).safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) throw badRequest('invalid_body', 'Expected {target?}')
    const res = confirmReply(db, user.id, c.req.param('id'), parsed.data.target)
    if ('error' in res) {
      if (res.error === 'unknown_target') throw badRequest('unknown_target', 'No such session')
      throw new HttpError(409, res.error, 'The reply cannot be confirmed')
    }
    return c.json({ id: c.req.param('id'), status: 'new', target: res.label, changed: res.changed })
  })

  r.post('/replies/:id/retry', async (c) => {
    const row = ownReply(c.get('user').id, c.req.param('id'))
    if (row.status !== 'failed') throw new HttpError(409, 'not_failed', 'Only a failed reply can be retried')
    if (!deps.stt.available) throw new HttpError(503, 'stt_unavailable', 'Speech recognition is not configured')
    if (!row.messageId) return c.json(await transcribeAndRoute(c.get('user'), row))
    const next = await transcribeReply(db, deps.stt, row)
    return c.json({ id: next.id, status: next.status, text: next.text, error: next.error })
  })

  r.patch('/replies/:id', async (c) => {
    const row = ownReply(c.get('user').id, c.req.param('id'))
    const parsed = z.object({ text: z.string().trim().min(1).max(4000) }).safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) throw badRequest('invalid_body', 'Expected {text}')
    // the status is part of the condition: a reply taken by the session a moment ago is not changed
    const upd = db
      .update(replies)
      .set({ text: parsed.data.text })
      .where(and(eq(replies.id, row.id), inArray(replies.status, ['draft', 'new', 'confirm'])))
      .returning()
      .get()
    if (!upd) throw new HttpError(409, 'not_editable', 'The reply is not waiting any more')
    return c.json(replyView(upd))
  })

  r.delete('/replies/:id', (c) => {
    const row = ownReply(c.get('user').id, c.req.param('id'))
    const upd = db
      .update(replies)
      .set({ status: 'cancelled' })
      .where(and(eq(replies.id, row.id), inArray(replies.status, ['draft', 'new', 'confirm', 'failed'])))
      .returning()
      .get()
    if (!upd) throw new HttpError(409, 'not_cancellable', 'The reply is not waiting any more')
    return c.json(replyView(upd))
  })

  // the owner reviewed the draft: optional edited text, then it becomes 'new' and the session's long poll wakes
  r.post('/replies/:id/send', async (c) => {
    const row = ownReply(c.get('user').id, c.req.param('id'))
    const parsed = z.object({ text: z.string().trim().min(1).max(4000).optional() }).safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) throw badRequest('invalid_body', 'Expected {text?}')
    // a reply routed without a message has no session until it is confirmed (/confirm)
    if (!row.claudeSession) throw new HttpError(409, 'no_target', 'The reply has no addressee yet')
    const upd = db
      .update(replies)
      .set({ status: 'new', ...(parsed.data.text ? { text: parsed.data.text } : {}) })
      .where(and(eq(replies.id, row.id), eq(replies.status, 'draft')))
      .returning()
      .get()
    if (!upd) throw new HttpError(409, 'not_draft', 'Only a draft can be sent')
    emitReply(upd.userId, upd.claudeSession as string)
    return c.json(replyView(upd))
  })

  r.get('/messages/:id/replies', (c) => {
    const m = ownMessage(c.get('user').id, c.req.param('id'))
    const rows = db.select().from(replies).where(eq(replies.messageId, m.id)).orderBy(desc(replies.createdAt)).all()
    return c.json({ replies: rows.map(replyView) })
  })

  // ---- pronunciation dictionary (own entries; the global ones are read-only here) ----

  r.get('/pronunciations', (c) => {
    const user = c.get('user')
    return c.json({
      mine: listPron(db, 'user', user.id).map(pronView),
      global: listPron(db, 'global', null).map(pronView),
    })
  })

  r.post('/pronunciations', async (c) => {
    const body = pronBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {match, replacement, lang?, note?}')
    const user = c.get('user')
    if (listPron(db, 'user', user.id).length >= MAX_PRONUNCIATIONS) throw badRequest('too_many', `At most ${MAX_PRONUNCIATIONS} entries`)
    return c.json(pronView(createPron(db, 'user', user.id, body.data)), 201)
  })

  r.patch('/pronunciations/:id', async (c) => {
    const body = pronPatch.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body')
    const row = updatePron(db, c.req.param('id'), 'user', c.get('user').id, body.data)
    if (!row) throw notFound('Entry not found')
    return c.json(pronView(row))
  })

  r.delete('/pronunciations/:id', (c) => {
    if (!deletePron(db, c.req.param('id'), 'user', c.get('user').id)) throw notFound('Entry not found')
    return c.json({ ok: true })
  })

  // One phrase with the user's current voice (for the "Прослушать" button); the dictionary applies as usual.
  const previewLimiter = new RateLimiter(10)
  r.post('/pronunciations/preview', async (c) => {
    const body = z
      .object({ text: z.string().trim().min(1).max(300), lang: z.enum(SUMMARY_LANGS).optional() })
      .safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {text}')
    const user = c.get('user')
    previewLimiter.check(user.id)
    let clip: string | null = null
    try {
      clip = await deps.tts.makeClip({
        text: body.data.text,
        voice: user.voice,
        lang: body.data.lang ?? user.lang,
        chime: false,
        rate: user.speechRate,
        userId: user.id,
      })
      const audio = readFileSync(clip)
      return c.body(audio, 200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' })
    } catch (e) {
      console.error('pronunciation preview failed:', e instanceof Error ? e.message : e)
      throw new HttpError(502, 'tts_failed', 'Could not synthesize the phrase')
    } finally {
      if (clip) rmSync(clip, { force: true })
    }
  })

  // ---- player diagnostics (iOS dictation research): events are kept per user, read back by the same user only ----

  r.post('/diag', async (c) => {
    const user = c.get('user')
    const raw = await c.req.text()
    if (new TextEncoder().encode(raw).length > DIAG_MAX_BODY) {
      return c.json({ error: 'payload_too_large', message: 'Request body is too large' }, 413)
    }
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      json = null
    }
    const body = diagBody.safeParse(json)
    if (!body.success) throw badRequest('invalid_body', 'Expected {events: [{t, type, data?}]} (max 100)')
    appendDiag(config.dataDir, user.id, body.data.events, c.req.header('user-agent') ?? '')
    return c.json({ ok: true, count: body.data.events.length })
  })

  r.get('/diag', (c) => c.json({ events: tailDiag(config.dataDir, c.get('user').id) }))

  // "Повторить в эфир": the last 1-3 messages (or one by id) go back on air in the user's own stream
  r.post('/history/replay', async (c) => {
    const user = c.get('user')
    const body = replayBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {count: 1..3} or {id}')
    return c.json(await replayMessages(deps, { user, station: stationOf(user.id), body: body.data }))
  })

  // two-channel mode: the station's queue and the voice channel of a device
  r.route('/', voiceRoutes(deps))

  return r
}
