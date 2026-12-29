// Two-channel mode: the queue, signed track URLs, the voice long poll, presence, device-only delivery.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { messages, presets, stations } from './db/schema'
import { HOLD_MS, START_TIMEOUT_MS, patchIf } from './delivery'
import { DEVICE_PRESENT_MS, MAX_VOICE_POLLS_PER_USER } from './devices'
import { TRACK_URL_TTL_MS } from './lib/signed-url'
import { newId } from './lib/ids'
import { KEEP_MS, RECENT_LIMIT, STALE_MS, isStale, silentClip } from './voice'
import { type T, login, setup, userWithKey } from './test-utils'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
})
afterEach(() => vi.useRealTimers())

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms)
const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
const settle = () => new Promise((r) => setTimeout(r, 15))

async function world(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts)
  const u = await userWithKey(t, 'a@x.io')
  const cookie = await login(t, 'a@x.io')
  return { t, ...u, cookie }
}

const poll = (t: T, cookie: string, device: string, wait = 0, signal?: AbortSignal) =>
  t.req(`/api/app/voice/next?device=${device}&wait=${wait}`, { cookie, signal })
type Msg = { id: string; session: string; text: string; durationSec: number | null; createdAt: string; audioUrl: string }
const msgsOf = async (res: Response) => ((await res.json()) as { messages: Msg[] }).messages
const state = (t: T, cookie: string, id: string, device: string, st: string) =>
  t.req(`/api/app/voice/${id}/state`, { method: 'POST', cookie, json: { device, state: st } })
const say = (t: T, token: string, text = 'hello') =>
  t.req('/api/say', { method: 'POST', json: { session: 's', text }, headers: auth(token) })
const deliveryOf = async (t: T, token: string, id: string) =>
  (await (await t.req(`/api/messages/${id}`, { headers: auth(token) })).json()) as {
    status: string
    reason: string | null
    attempts: number
  }
const rowOf = (t: T, id: string) => t.db.select().from(messages).where(eq(messages.id, id)).get()
const setSource = (t: T, userId: string, source: unknown, musicOn = true) =>
  t.db
    .update(stations)
    .set({ source: JSON.stringify(source), musicOn })
    .where(eq(stations.userId, userId))
    .run()
const tick = async (t: T) => {
  await settle()
  await t.delivery.tick()
}

describe('GET /api/app/queue', () => {
  it('is protected by the session', async () => {
    const t = setup()
    expect((await t.req('/api/app/queue')).status).toBe(401)
  })

  it('relay, silence and music switched off', async () => {
    const { t, user, cookie } = await world()
    const get = async () => (await (await t.req('/api/app/queue', { cookie })).json()) as Record<string, unknown>
    expect(await get()).toEqual({ type: 'silence' })
    setSource(t, user.id, { type: 'relay', url: 'https://radio.example/live.mp3' })
    expect(await get()).toEqual({ type: 'relay', url: 'https://radio.example/live.mp3' })
    setSource(t, user.id, { type: 'relay', url: 'https://radio.example/live.mp3' }, false)
    expect(await get()).toEqual({ type: 'silence' })
    // the device keeps its own music switch: the station's switch does not silence its queue
    const own = (await (await t.req('/api/app/queue?ignoreSwitch=1', { cookie })).json()) as Record<string, unknown>
    expect(own).toEqual({ type: 'relay', url: 'https://radio.example/live.mp3' })
  })

  it('folder and own playlists: tracks in the engine order with signed absolute urls', async () => {
    const { t, user, cookie } = await world()
    mkdirSync(join(t.music, 'Jazz'), { recursive: true })
    mkdirSync(join(t.music, 'Rock'), { recursive: true })
    writeFileSync(join(t.music, 'Jazz', 'b.mp3'), 'bbb')
    writeFileSync(join(t.music, 'Jazz', 'a.mp3'), 'aaa')
    writeFileSync(join(t.music, 'Rock', 'r.mp3'), 'rrr')
    await t.library.scan()
    type Q = { type: string; order: string; tracks: { id: string; title: string; artist: string; durationSec: number; url: string }[] }
    const get = async () => (await (await t.req('/api/app/queue', { cookie })).json()) as Q

    setSource(t, user.id, { type: 'playlist', dir: 'Jazz', order: 'shuffle' })
    let q = await get()
    expect(q).toMatchObject({ type: 'tracks', order: 'shuffle' })
    expect(q.tracks.map((x) => x.title)).toEqual(['a.mp3', 'b.mp3'])
    expect(q.tracks[0]).toMatchObject({ artist: 'Artist', durationSec: 100 })
    expect(q.tracks[0]?.url).toMatch(/^http:\/\/radio\.test\/api\/track\/[^?]+\?e=\d+&s=[\w-]+$/)

    setSource(t, user.id, { type: 'playlist', dir: '', order: 'ordered' })
    q = await get()
    expect(q.order).toBe('sequential')
    expect(q.tracks).toHaveLength(3)

    const ids = q.tracks.map((x) => x.id)
    const created = await t.req('/api/app/playlists', {
      method: 'POST',
      cookie,
      json: { name: 'mine', orderMode: 'ordered', trackIds: [ids[2], ids[0]] },
    })
    const pl = (await created.json()) as { id: string }
    setSource(t, user.id, { type: 'userplaylist', playlistId: pl.id })
    q = await get()
    expect(q.order).toBe('sequential')
    expect(q.tracks.map((x) => x.id)).toEqual([ids[2], ids[0]])
  })
})

describe('GET /api/track/:id (signed)', () => {
  async function urls() {
    const w = await world()
    writeFileSync(join(w.t.music, 'one.mp3'), '0123456789')
    writeFileSync(join(w.t.music, 'two.mp3'), 'abcdef')
    await w.t.library.scan()
    setSource(w.t, w.user.id, { type: 'playlist', dir: '', order: 'ordered' })
    const q = (await (await w.t.req('/api/app/queue', { cookie: w.cookie })).json()) as { tracks: { title: string; url: string }[] }
    const rel = (u: string) => u.replace('http://radio.test', '')
    return { ...w, one: rel(q.tracks[0]?.url ?? ''), two: rel(q.tracks[1]?.url ?? '') }
  }

  it('serves the file without a session, with Range', async () => {
    const { t, one } = await urls()
    const res = await t.req(one)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('0123456789')
    const part = await t.req(one, { headers: { Range: 'bytes=2-4' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await part.text()).toBe('234')
  })

  it('a tampered signature or expiry, or the signature of another track: 403', async () => {
    const { t, one, two } = await urls()
    const u = new URL(`http://x${one}`)
    const sig = u.searchParams.get('s') ?? ''
    const exp = Number(u.searchParams.get('e'))
    expect((await t.req(`${u.pathname}?e=${exp}&s=${sig.slice(0, -2)}AA`)).status).toBe(403)
    expect((await t.req(`${u.pathname}?e=${exp + 1000}&s=${sig}`)).status).toBe(403)
    expect((await t.req(`${u.pathname}?e=${exp}`)).status).toBe(403)
    const other = new URL(`http://x${two}`)
    expect((await t.req(`${u.pathname}?e=${exp}&s=${other.searchParams.get('s')}`)).status).toBe(403)
  })

  it('expired: 410', async () => {
    const { t, one } = await urls()
    advance(TRACK_URL_TTL_MS + 1000)
    expect((await t.req(one)).status).toBe(410)
  })

  it('the signature stays out of the access log (the log prints the path only)', async () => {
    const { t, one } = await urls()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const prev = process.env.VITEST
    delete process.env.VITEST
    try {
      await t.req(one)
    } finally {
      process.env.VITEST = prev
    }
    const lines = log.mock.calls.map((c) => String(c[0]))
    log.mockRestore()
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toMatch(/[?&]s=/)
  })
})

describe('voice long poll and presence', () => {
  it('validates the device id and the wait', async () => {
    const { t, cookie } = await world()
    expect((await poll(t, cookie, 'bad_id!')).status).toBe(400)
    expect((await poll(t, cookie, 'ok-1', 26)).status).toBe(400)
    expect((await t.req('/api/app/voice/next', { cookie })).status).toBe(400)
    expect((await t.req('/api/app/voice/next?device=a', {})).status).toBe(401)
  })

  it('returns at once with wait=0 and empty after the wait', async () => {
    const { t, cookie } = await world({ listeners: 0 })
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    const res = await poll(t, cookie, 'd1', 0.05)
    expect(await msgsOf(res)).toEqual([])
  })

  it('answers when a message arrives', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    const waiting = poll(t, cookie, 'd1', 5)
    await settle()
    const r = await say(t, token, 'wake up')
    expect(r.status).toBe(200)
    const list = await msgsOf(await waiting)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ text: 'wake up', session: 's', audioUrl: `/api/app/history/${list[0]?.id}/audio/voice` })
    expect(t.engine.push).not.toHaveBeenCalled()
  })

  it('an abort frees the poll; a new poll of the same device replaces the old one', async () => {
    const { t, user, cookie } = await world({ listeners: 0 })
    const ctrl = new AbortController()
    const p = poll(t, cookie, 'd1', 20, ctrl.signal)
    await settle()
    expect(t.deps.devices.count(user.id)).toBe(1)
    ctrl.abort()
    await p
    // no open poll left: presence ends DEVICE_PRESENT_MS after the last sighting
    advance(DEVICE_PRESENT_MS + 1000)
    expect(t.deps.devices.count(user.id)).toBe(0)

    const first = poll(t, cookie, 'd2', 20)
    await settle()
    const second = poll(t, cookie, 'd2', 0.05)
    expect(await msgsOf(await first)).toEqual([])
    expect(await msgsOf(await second)).toEqual([])
  })

  it('limits the open polls per user', async () => {
    const { t, cookie } = await world({ listeners: 0 })
    const ctrl = new AbortController()
    const open = Array.from({ length: MAX_VOICE_POLLS_PER_USER }, (_, i) => poll(t, cookie, `d${i}`, 20, ctrl.signal))
    await settle()
    expect((await poll(t, cookie, 'extra')).status).toBe(429)
    // an already open device may poll again
    const again = poll(t, cookie, 'd0', 0.05)
    expect((await again).status).toBe(200)
    ctrl.abort()
    await Promise.all(open)
  })

  it('presence counts as listening: status, grace after DELETE, no hold change', async () => {
    const { t, token, cookie, station } = await world({ listeners: 0 })
    const status = async () =>
      (await (await t.req('/api/status', { headers: auth(token) })).json()) as {
        listeners: number
        listening: boolean
        reconnecting: boolean
      }
    expect(await status()).toMatchObject({ listeners: 0, listening: false })
    await poll(t, cookie, 'd1')
    expect(await status()).toMatchObject({ listeners: 1, listening: true, reconnecting: false })
    // a second device counts too
    await poll(t, cookie, 'd2')
    expect((await status()).listeners).toBe(2)
    // the engine hold looks at icecast only: nobody on the stream -> hold, whatever the devices do
    expect(t.engine.setHold).toHaveBeenLastCalledWith(station.id, true)
    expect(t.engine.setHold).not.toHaveBeenCalledWith(station.id, false)

    expect((await t.req('/api/app/voice/device?device=d1', { method: 'DELETE', cookie })).status).toBe(200)
    expect((await status()).listeners).toBe(1)
    await t.req('/api/app/voice/device?device=d2', { method: 'DELETE', cookie })
    // gone, but the 180 s grace of the last sighting still holds
    expect(await status()).toMatchObject({ listeners: 0, listening: true, reconnecting: true })
    advance(180_000 + 1000)
    expect(await status()).toMatchObject({ listening: false })
  })

  it('a sighting is stored, so the grace survives a restart', async () => {
    const { t, cookie, station } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    expect(t.deps.listeners.lastSeenAt(station.id)).toBe(Date.now())
  })

  it('stream listeners and devices add up; the hold follows icecast alone', async () => {
    const { t, token, cookie, station } = await world({ listeners: 1 })
    await poll(t, cookie, 'd1')
    const s = (await (await t.req('/api/status', { headers: auth(token) })).json()) as { listeners: number }
    expect(s.listeners).toBe(2)
    expect(t.engine.setHold).toHaveBeenLastCalledWith(station.id, false)
    t.state.listeners = 0
    await t.deps.listeners.observe(station.id)
    expect(t.engine.setHold).toHaveBeenLastCalledWith(station.id, true)
  })
})

describe('device-only delivery', () => {
  it('full cycle: onair -> started -> playing -> played -> aired, the engine is not used', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const r = (await (await say(t, token)).json()) as { id: string; status: string; listeners: number }
    expect(r).toMatchObject({ status: 'aired', listeners: 1 })
    expect(await deliveryOf(t, token, r.id)).toMatchObject({ status: 'on_air_queued' })
    const list = await msgsOf(await poll(t, cookie, 'd1'))
    expect(list.map((m) => m.id)).toEqual([r.id])
    // not handed over twice in one round
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])

    expect((await state(t, cookie, r.id, 'd1', 'started')).status).toBe(200)
    expect(await deliveryOf(t, token, r.id)).toMatchObject({ status: 'playing' })
    expect(rowOf(t, r.id)?.startedAt).toBe(Date.now())
    // idempotent
    await state(t, cookie, r.id, 'd1', 'started')
    advance(5000)
    await state(t, cookie, r.id, 'd1', 'played')
    await state(t, cookie, r.id, 'd1', 'played')
    await state(t, cookie, r.id, 'd1', 'failed')
    await state(t, cookie, r.id, 'd1', 'started')
    expect(await deliveryOf(t, token, r.id)).toMatchObject({ status: 'played' })
    expect(rowOf(t, r.id)?.endedAt).toBe(Date.now())
    await tick(t)
    expect(await deliveryOf(t, token, r.id)).toMatchObject({ status: 'played' })
    expect(t.engine.push).not.toHaveBeenCalled()
    expect(t.engine.msgStates).not.toHaveBeenCalled()
  })

  it('the tick does not mark a device-only message as lost', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const r = (await (await say(t, token)).json()) as { id: string }
    advance(10_000)
    await poll(t, cookie, 'd1')
    await tick(t)
    expect(await deliveryOf(t, token, r.id)).toMatchObject({ status: 'on_air_queued' })
  })

  it('no start: offered once more, then failed (not_started)', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    advance(START_TIMEOUT_MS + 1000)
    // the second offer (the first response may have been lost); the tick then starts round 2
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued', attempts: 2 })
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    // at most twice per device
    advance(START_TIMEOUT_MS + 1000)
    await poll(t, cookie, 'd1')
    await tick(t)
    // round 2 got no start: held once inside the hold window (back through waiting, no third offer to the device), then failed
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued', attempts: 3 })
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    await tick(t)
    advance(START_TIMEOUT_MS + 1000)
    await poll(t, cookie, 'd1')
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'failed', reason: 'not_started' })
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    // a late true report still wins
    await state(t, cookie, id, 'd1', 'started')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'playing' })
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
  })

  it('an open poll gets the second offer by itself', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    advance(START_TIMEOUT_MS + 1000)
    const open = poll(t, cookie, 'd1', 5)
    await settle()
    await t.delivery.tick()
    expect((await msgsOf(await open)).map((m) => m.id)).toEqual([id])
  })

  it('the device vanishes before the start: back to waiting, then delivered to the one that returns', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    advance(DEVICE_PRESENT_MS + 1000)
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'waiting' })
    expect(rowOf(t, id)?.route).toBe('device')
    // the device is back within the hold
    const back = await poll(t, cookie, 'd1')
    await tick(t)
    expect(await msgsOf(back)).toEqual([])
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued' })
    expect((await msgsOf(await poll(t, cookie, 'd1'))).map((m) => m.id)).toEqual([id])
    await state(t, cookie, id, 'd1', 'started')
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
  })

  it('a message that nobody takes within the hold is skipped', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    advance(DEVICE_PRESENT_MS + 1000)
    await tick(t)
    advance(HOLD_MS)
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'skipped', reason: 'expired' })
  })

  it('a device that came later does not get earlier messages', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    await say(t, token)
    advance(1000)
    expect(await msgsOf(await poll(t, cookie, 'd2'))).toEqual([])
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
  })

  it('failure: counts only when no other device started it', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    const a = (await (await say(t, token, 'a')).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    expect(await msgsOf(await poll(t, cookie, 'd2'))).toHaveLength(1)
    await state(t, cookie, a.id, 'd1', 'started')
    await state(t, cookie, a.id, 'd2', 'failed')
    expect(await deliveryOf(t, token, a.id)).toMatchObject({ status: 'playing' })

    const b = (await (await say(t, token, 'b')).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    await state(t, cookie, b.id, 'd1', 'failed')
    expect(await deliveryOf(t, token, b.id)).toMatchObject({ status: 'on_air_queued' })
    await state(t, cookie, b.id, 'd2', 'failed')
    expect(await deliveryOf(t, token, b.id)).toMatchObject({ status: 'failed', reason: 'device_failed' })
    await state(t, cookie, b.id, 'd1', 'started')
    expect(await deliveryOf(t, token, b.id)).toMatchObject({ status: 'failed' })
  })

  it('a single device failing: failed', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await state(t, cookie, id, 'd1', 'started')
    await state(t, cookie, id, 'd1', 'failed')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'failed', reason: 'device_failed' })
  })

  it('a playing message without "played" ends after its length plus a minute', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await state(t, cookie, id, 'd1', 'started')
    advance(200_000)
    await poll(t, cookie, 'd1')
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
  })

  it('icecast unreachable but a device present: the message still reaches the device', async () => {
    const { t, token, cookie } = await world({ listeners: null })
    const nobody = await say(t, token)
    expect(nobody.status).toBe(503)
    await poll(t, cookie, 'd1')
    const r = await say(t, token)
    expect(r.status).toBe(200)
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
  })

  it('an uploaded audio file goes to the device the same way', async () => {
    const { t, user, cookie, station } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const id = newId()
    const clip = join(t.dir, `${id}.mp3`)
    writeFileSync(clip, 'x')
    t.db
      .insert(messages)
      .values({
        id,
        userId: user.id,
        session: 'audio',
        text: 'Song',
        status: 'waiting',
        type: 'audio',
        durationSec: 30,
        clipPath: clip,
        createdAt: new Date().toISOString(),
      })
      .run()
    expect(await t.delivery.offer(id, station.id)).toBe('onair')
    expect(t.engine.pushTrack).not.toHaveBeenCalled()
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toMatchObject([{ id, text: 'Song', durationSec: 30 }])
  })

  it("another user's message is refused", async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    const other = await userWithKey(t, 'b@x.io')
    const otherCookie = await login(t, 'b@x.io')
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect((await state(t, otherCookie, id, 'd1', 'started')).status).toBe(404)
    expect((await state(t, otherCookie, 'nope', 'd1', 'started')).status).toBe(404)
    expect(await msgsOf(await poll(t, otherCookie, 'd9'))).toEqual([])
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued' })
    // the refused reports changed nothing for the owner
    expect(rowOf(t, id)?.status).toBe('onair')
    expect(other.user.id).not.toBe(rowOf(t, id)?.userId)
    expect((await state(t, cookie, id, 'bad id', 'started')).status).toBe(400)
    expect((await state(t, cookie, id, 'd1', 'bogus')).status).toBe(400)
  })
})

describe('mixed: stream listener and a device', () => {
  it('goes to the engine and to the device; the status follows the engine', async () => {
    const { t, token, cookie } = await world({ listeners: 1 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string; listeners: number }
    expect(t.engine.push).toHaveBeenCalledTimes(1)
    expect(rowOf(t, id)?.route).toBe('both')
    expect((await msgsOf(await poll(t, cookie, 'd1'))).map((m) => m.id)).toEqual([id])
    // device reports do not disturb it
    await state(t, cookie, id, 'd1', 'failed')
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued' })
    t.engine.msgStates.mockResolvedValue([{ id, state: 'playing', started: Date.now() / 1000 } as never])
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'playing' })
    t.engine.msgStates.mockResolvedValue([{ id, state: 'done', started: Date.now() / 1000, ended: Date.now() / 1000 + 3 } as never])
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
  })

  it('stream only: the old path is unchanged (route engine, not offered to devices)', async () => {
    const { t, token, cookie } = await world({ listeners: 1 })
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(rowOf(t, id)?.route).toBe('engine')
    await poll(t, cookie, 'd1')
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
  })
})

describe('per-device bookkeeping', () => {
  it('a message queued behind another one the device plays does not time out', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    t.media.probe.mockResolvedValue({ durationSec: 200, hasAudio: true })
    await poll(t, cookie, 'd1')
    const a = (await (await say(t, token, 'a')).json()) as { id: string }
    advance(10)
    const b = (await (await say(t, token, 'b')).json()) as { id: string }
    expect((await msgsOf(await poll(t, cookie, 'd1'))).map((m) => m.id)).toEqual([a.id, b.id])
    await state(t, cookie, a.id, 'd1', 'started')
    // a long clip (200 s, its real length is stored): b waits well beyond the start timeout
    for (let i = 0; i < 4; i++) {
      advance(START_TIMEOUT_MS)
      await poll(t, cookie, 'd1')
      await tick(t)
    }
    expect(await deliveryOf(t, token, b.id)).toMatchObject({ status: 'on_air_queued', attempts: 1 })
    await state(t, cookie, a.id, 'd1', 'played')
    await state(t, cookie, b.id, 'd1', 'started')
    expect(await deliveryOf(t, token, b.id)).toMatchObject({ status: 'playing' })
  })

  it('a mixed message the engine finished is still offered to a device that polled late; a started one is not offered again', async () => {
    const { t, token, cookie } = await world({ listeners: 1 })
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    await state(t, cookie, id, 'd1', 'played')
    t.engine.msgStates.mockResolvedValue([{ id, state: 'done', started: Date.now() / 1000, ended: Date.now() / 1000 + 2 } as never])
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
    // d2 was present at the push and has not reported: still gets it, d1 does not
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    expect((await msgsOf(await poll(t, cookie, 'd2'))).map((m) => m.id)).toEqual([id])
  })

  it('a device message another device played is still offered to a present device that has not reported', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await state(t, cookie, id, 'd1', 'started')
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
    expect((await msgsOf(await poll(t, cookie, 'd2'))).map((m) => m.id)).toEqual([id])
  })

  it('no repeat to a device that started it, also after an engine re-push changes pushedAt', async () => {
    const { t, token, cookie } = await world({ listeners: 1 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    await state(t, cookie, id, 'd1', 'started')
    // the engine does not know the clip: it is pushed again (new pushedAt)
    advance(5000)
    await t.delivery.tick()
    await tick(t)
    expect(rowOf(t, id)?.attempts).toBe(2)
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
  })

  it('reports while the message is back in waiting are accepted', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    advance(DEVICE_PRESENT_MS + 1000)
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'waiting' })
    await poll(t, cookie, 'd1')
    await state(t, cookie, id, 'd1', 'started')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'playing' })
  })

  it('after an app restart (empty hub) a report for a message of a stored device route is accepted', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    ;(t.deps.devices as unknown as { msgs: Map<string, unknown> }).msgs.clear()
    t.db.update(messages).set({ status: 'waiting', pushedAt: null }).where(eq(messages.id, id)).run()
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
    // an engine-routed message is never touched by reports
    const e = newId()
    t.db
      .insert(messages)
      .values({
        id: e,
        userId: rowOf(t, id)?.userId ?? '',
        session: 's',
        text: 'e',
        status: 'onair',
        route: 'engine',
        createdAt: new Date().toISOString(),
      })
      .run()
    await state(t, cookie, e, 'd1', 'played')
    expect(rowOf(t, e)?.status).toBe('onair')
  })

  it('a report does not bring a deleted device back', async () => {
    const { t, token, cookie, user } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await t.req('/api/app/voice/device?device=d1', { method: 'DELETE', cookie })
    expect(t.deps.devices.count(user.id)).toBe(0)
    await state(t, cookie, id, 'd1', 'started')
    expect(t.deps.devices.count(user.id)).toBe(0)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'playing' })
  })

  it('failed is final only when no other present device can still play it', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    // d2 never got it (no poll yet) but is present: it can still play it
    await state(t, cookie, id, 'd1', 'failed')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'on_air_queued' })
    await state(t, cookie, id, 'd2', 'failed')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'failed', reason: 'device_failed' })
  })

  it('a stale tick row does not move a message back (conditional update)', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    const stale = rowOf(t, id) as NonNullable<ReturnType<typeof rowOf>>
    await poll(t, cookie, 'd1')
    await state(t, cookie, id, 'd1', 'started')
    await state(t, cookie, id, 'd1', 'played')
    expect(patchIf(t.db, stale, { status: 'failed', reason: 'not_started' })).toBe(false)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
  })

  it('a stream listener connecting while a device holds the message gets it pushed to the engine at once', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(t.engine.push).not.toHaveBeenCalled()
    t.state.listeners = 1
    await tick(t)
    expect(t.engine.push).toHaveBeenCalledTimes(1)
    expect(rowOf(t, id)?.route).toBe('both')
    // a started message is left to the device
    t.state.listeners = 0
    const b = (await (await say(t, token, 'b')).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await state(t, cookie, b.id, 'd1', 'started')
    t.state.listeners = 1
    await tick(t)
    expect(t.engine.push).toHaveBeenCalledTimes(1)
  })
})

describe('queue edge cases', () => {
  it('a missing or empty folder is silence', async () => {
    const { t, user, cookie } = await world()
    const get = async () => (await (await t.req('/api/app/queue', { cookie })).json()) as Record<string, unknown>
    setSource(t, user.id, { type: 'playlist', dir: 'Nope', order: 'shuffle' })
    expect(await get()).toEqual({ type: 'silence' })
    setSource(t, user.id, { type: 'playlist', dir: '', order: 'shuffle' })
    expect(await get()).toEqual({ type: 'silence' })
    setSource(t, user.id, { type: 'playlist', dir: '../etc', order: 'shuffle' })
    expect(await get()).toEqual({ type: 'silence' })
  })
})

describe('length of a voice clip', () => {
  it('the real length of the clip is stored; an unreadable one stays unknown', async () => {
    const { t, token } = await world({ listeners: 1 })
    t.media.probe.mockResolvedValueOnce({ durationSec: 41.2, hasAudio: true })
    const a = (await (await say(t, token)).json()) as { id: string }
    expect(rowOf(t, a.id)?.durationSec).toBe(42)
    t.media.probe.mockRejectedValueOnce(new Error('no ffprobe'))
    const b = (await (await say(t, token)).json()) as { id: string }
    expect(rowOf(t, b.id)?.durationSec).toBeNull()
  })
})

describe('admin listener counts', () => {
  it('/users, /server and /presets count the present devices like everywhere else', async () => {
    const { t, cookie, user } = await world({ listeners: 0 })
    setSource(t, user.id, { type: 'relay', url: 'https://radio.example/live.mp3' })
    t.db.insert(presets).values({ id: 'p1', name: 'P', url: 'https://radio.example/live.mp3', position: 0 }).run()
    await t.db.$client.prepare("update users set role = 'admin'").run()
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    const get = async (path: string) =>
      (await (await t.req(`/api/admin${path}`, { cookie })).json()) as {
        users: { listeners: number }[]
        presets: { listeners: number }[]
        listeners: number
      }
    expect((await get('/users')).users[0]?.listeners).toBe(2)
    expect((await get('/server')).listeners).toBe(2)
    expect((await get('/presets')).presets[0]?.listeners).toBe(2)
  })
})

describe('lost responses, late words, engine retry, per-device queue', () => {
  it('a lost poll response: the second offer 30 s later, also for mixed and finished messages, never after a report', async () => {
    const { t, token, cookie } = await world({ listeners: 1 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toHaveLength(1)
    // the response never arrived: nothing reported, polling again at once gives nothing, after 30 s the same message
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
    advance(31_000)
    t.engine.msgStates.mockResolvedValue([{ id, state: 'done', started: Date.now() / 1000 - 5, ended: Date.now() / 1000 } as never])
    await tick(t)
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
    expect((await msgsOf(await poll(t, cookie, 'd1'))).map((m) => m.id)).toEqual([id])
    // the offers per device are capped
    advance(31_000)
    expect(await msgsOf(await poll(t, cookie, 'd1'))).toEqual([])
  })

  it('late started / played win over an expired or engine-failed message', async () => {
    const { t, token, cookie, user } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    await poll(t, cookie, 'd1')
    t.db.update(messages).set({ status: 'skipped', reason: 'expired' }).where(eq(messages.id, id)).run()
    await state(t, cookie, id, 'd1', 'played')
    expect(await deliveryOf(t, token, id)).toMatchObject({ status: 'played' })
    // a mixed message the engine failed
    const b = newId()
    t.db
      .insert(messages)
      .values({
        id: b,
        userId: user.id,
        session: 's',
        text: 'b',
        status: 'failed',
        reason: 'not_started',
        route: 'both',
        pushedAt: Date.now(),
        createdAt: new Date().toISOString(),
      })
      .run()
    await state(t, cookie, b, 'd1', 'played')
    expect(rowOf(t, b)?.status).toBe('aired')
  })

  it('a late started of a mixed message sticks: the engine tick does not roll it back, a later played gives aired', async () => {
    const { t, cookie, user } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const b = newId()
    t.db
      .insert(messages)
      .values({
        id: b,
        userId: user.id,
        session: 's',
        text: 'b',
        status: 'failed',
        reason: 'not_started',
        route: 'both',
        pushedAt: Date.now(),
        createdAt: new Date().toISOString(),
      })
      .run()
    await state(t, cookie, b, 'd1', 'started')
    expect(rowOf(t, b)).toMatchObject({ status: 'playing', route: 'device', reason: null })
    t.engine.msgStates.mockResolvedValue([])
    await tick(t)
    expect(rowOf(t, b)?.status).toBe('playing')
    await state(t, cookie, b, 'd1', 'played')
    expect(rowOf(t, b)?.status).toBe('aired')
  })

  it('pushing a device message to the engine leaves the engine one re-push', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const { id } = (await (await say(t, token)).json()) as { id: string }
    advance(START_TIMEOUT_MS + 1000)
    await poll(t, cookie, 'd1')
    await tick(t)
    expect(rowOf(t, id)?.attempts).toBe(2)
    t.state.listeners = 1
    await tick(t)
    expect(rowOf(t, id)).toMatchObject({ route: 'both', attempts: 1 })
  })

  it('the queue is per device: another device that is free does not time out with the first', async () => {
    const { t, token, cookie } = await world({ listeners: 0 })
    await poll(t, cookie, 'd1')
    const a = (await (await say(t, token, 'a')).json()) as { id: string }
    advance(10)
    await poll(t, cookie, 'd1')
    const b = (await (await say(t, token, 'b')).json()) as { id: string }
    await poll(t, cookie, 'd1')
    await state(t, cookie, a.id, 'd1', 'started')
    // a second device joins and is offered b only; it is not busy: b times out normally for it
    advance(10)
    await poll(t, cookie, 'd2')
    const c = (await (await say(t, token, 'c')).json()) as { id: string }
    expect((await msgsOf(await poll(t, cookie, 'd2'))).map((m) => m.id)).toEqual([c.id])
    advance(START_TIMEOUT_MS + 1000)
    await poll(t, cookie, 'd1')
    await poll(t, cookie, 'd2')
    await tick(t)
    // c is offered to d1 as well (busy) and d2 (free): not busy overall, so the timeout runs
    expect(rowOf(t, c.id)?.attempts).toBe(2)
    expect(rowOf(t, b.id)?.attempts).toBe(1)
  })
})

describe('a backlog: only the latest messages sound', () => {
  it('the rule', () => {
    const m = { ageMs: STALE_MS + 1, started: false, requested: false, kept: false, newer: RECENT_LIMIT }
    expect(isStale(m)).toBe(true)
    expect(isStale({ ...m, ageMs: STALE_MS })).toBe(false)
    expect(isStale({ ...m, newer: RECENT_LIMIT - 1 })).toBe(false)
    expect(isStale({ ...m, started: true })).toBe(false)
    expect(isStale({ ...m, requested: true })).toBe(false)
    expect(isStale({ ...m, kept: true })).toBe(false)
  })

  // the device takes every message by its poll and plays nothing (headphones off)
  async function backlog(n: number, gapMs = 1000) {
    const w = await world({ listeners: 0 })
    const got: Msg[] = []
    let k = 0
    const add = async () => {
      await poll(w.t, w.cookie, 'd1')
      const res = await say(w.t, w.token, `m${++k}`)
      expect(res.status).toBe(200)
      got.push(...(await msgsOf(await poll(w.t, w.cookie, 'd1'))).filter((m) => !got.some((g) => g.id === m.id)))
      advance(gapMs)
    }
    for (let i = 0; i < n; i++) await add()
    return { ...w, got, add }
  }
  type W = Awaited<ReturnType<typeof backlog>>
  // what the app does with one message of its queue; true = it heard the real clip
  async function play(w: W, m: Msg | undefined) {
    if (!m) throw new Error('no message')
    const res = await w.t.req(m.audioUrl, { cookie: w.cookie })
    expect(res.status).toBe(200)
    const body = Buffer.from(await res.arrayBuffer())
    await state(w.t, w.cookie, m.id, 'd1', 'started')
    await state(w.t, w.cookie, m.id, 'd1', 'played')
    return body.toString() === 'x'
  }

  it('45 collected messages: the last 5 sound, in order; the rest is silence and skipped / stale', async () => {
    const w = await backlog(45, 60_000)
    expect(w.got).toHaveLength(45)
    advance(3600_000)
    const heard: string[] = []
    for (const m of w.got) if (await play(w, m)) heard.push(m.text)
    expect(heard).toEqual(['m41', 'm42', 'm43', 'm44', 'm45'])
    for (const m of w.got.slice(0, 40)) expect(rowOf(w.t, m.id)).toMatchObject({ status: 'skipped', reason: 'stale', startedAt: null })
    for (const m of w.got.slice(40)) expect(rowOf(w.t, m.id)?.status).toBe('aired')
  })

  it('a stale message: silent WAV without caching, silence again, reports change nothing, history has the real clip', async () => {
    const w = await backlog(6)
    advance(STALE_MS)
    const first = w.got[0] as Msg
    for (let i = 0; i < 2; i++) {
      const res = await w.t.req(first.audioUrl, { cookie: w.cookie })
      expect(res.headers.get('content-type')).toBe('audio/wav')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(Buffer.from(await res.arrayBuffer())).toEqual(silentClip())
    }
    for (const st of ['started', 'failed', 'played']) {
      expect((await state(w.t, w.cookie, first.id, 'd1', st)).status).toBeLessThan(300)
      expect(rowOf(w.t, first.id)).toMatchObject({ status: 'skipped', reason: 'stale' })
    }
    await tick(w.t)
    expect(rowOf(w.t, first.id)).toMatchObject({ status: 'skipped', reason: 'stale' })
    const real = await w.t.req(`/api/app/history/${first.id}/audio`, { cookie: w.cookie })
    expect(await real.text()).toBe('x')
  })

  it('a burst of 8 messages in a minute is not cut', async () => {
    const w = await backlog(8, 7000)
    for (const m of w.got) {
      expect(await play(w, m)).toBe(true)
      advance(10_000)
    }
  })

  it('a new message while the last 5 play does not push one of them out', async () => {
    const w = await backlog(10)
    advance(3600_000)
    for (const m of w.got.slice(0, 5)) expect(await play(w, m)).toBe(false)
    await w.add()
    for (const m of w.got.slice(5)) expect(await play(w, m)).toBe(true)
    expect(w.got).toHaveLength(11)
  })

  it('a long pause in the middle of the last 5: they are a backlog again', async () => {
    const w = await backlog(6)
    advance(3600_000)
    expect(await play(w, w.got[0])).toBe(false)
    for (let i = 0; i < 5; i++) await w.add()
    advance(KEEP_MS)
    expect(await play(w, w.got[1])).toBe(false)
    expect(await play(w, w.got[6])).toBe(true)
  })

  it('the poll after a gap does not hand a stale message over', async () => {
    const w = await backlog(6)
    const [first, ...rest] = w.got as [Msg, ...Msg[]]
    w.t.db
      .update(messages)
      .set({ status: 'onair', startedAt: null, pushedAt: Date.now() + STALE_MS })
      .where(eq(messages.userId, w.user.id))
      .run()
    advance(STALE_MS)
    // another device that was present before the push
    const list = await msgsOf(await poll(w.t, w.cookie, 'd2'))
    expect(list.map((m) => m.id)).toEqual(rest.map((m) => m.id))
    expect(rowOf(w.t, first.id)).toMatchObject({ status: 'skipped', reason: 'stale' })
  })

  it('a replay the person asked for is not cut', async () => {
    const w = await backlog(6)
    const first = w.got[0] as Msg
    w.t.db.update(messages).set({ note: 'replay' }).where(eq(messages.id, first.id)).run()
    advance(STALE_MS)
    expect(await play(w, first)).toBe(true)
  })

  it('a mixed message the engine played keeps its status, the device gets silence', async () => {
    const w = await backlog(6)
    const first = w.got[0] as Msg
    w.t.db.update(messages).set({ route: 'both', status: 'aired', startedAt: Date.now() }).where(eq(messages.id, first.id)).run()
    advance(STALE_MS)
    expect(await play(w, first)).toBe(false)
    expect(rowOf(w.t, first.id)).toMatchObject({ status: 'aired', reason: null })
  })
})
