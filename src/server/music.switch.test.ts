// The "Music" switch: off = only the voice is on air (the engine gets silence, the stored source stays); on = the stored source again.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { learnPlays, stations, users } from './db/schema'
import { LearnScheduler } from './learn/scheduler'
import { createPlaylist } from './playlists'
import { addUser, login, setup } from './test-utils'

const MIGRATIONS = join(__dirname, '../../migrations')

describe('migration 0012_music_switch', () => {
  it('adds music_on (default on) and switches it off for silence stations only', () => {
    const sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = OFF')
    const files = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .sort()
    const run = (f: string) => {
      for (const stmt of readFileSync(join(MIGRATIONS, f), 'utf8').split('--> statement-breakpoint')) sqlite.exec(stmt)
    }
    const last = files.findIndex((f) => f.startsWith('0012_'))
    expect(last).toBeGreaterThan(0)
    for (const f of files.slice(0, last)) run(f)
    const ins = sqlite.prepare(
      "insert into stations (id, user_id, listen_token, source, created_at, updated_at) values (?, ?, 't', ?, 'x', 'x')",
    )
    ins.run('s1', 'u1', '{"type":"silence"}')
    ins.run('s2', 'u2', '{"type":"playlist","dir":"","order":"shuffle"}')
    run(files[last] as string)
    const rows = sqlite.prepare('select id, source, music_on from stations order by id').all()
    expect(rows).toEqual([
      { id: 's1', source: '{"type":"silence"}', music_on: 0 },
      { id: 's2', source: '{"type":"playlist","dir":"","order":"shuffle"}', music_on: 1 },
    ])
  })
})

async function withPlaylist() {
  const t = setup()
  for (const n of ['a1.mp3', 'a2.mp3']) writeFileSync(join(t.music, n), 'x')
  await t.library.scan()
  const { user, station } = await addUser(t, 'u@x.io')
  const cookie = await login(t, 'u@x.io')
  const pl = createPlaylist(t.db, user.id, {
    name: 'Mine',
    orderMode: 'ordered',
    trackIds: t.library.matching({}, 5).tracks.map((x) => x.id),
  })
  const source = { type: 'userplaylist', playlistId: pl.id }
  t.db
    .update(stations)
    .set({ source: JSON.stringify(source) })
    .where(eq(stations.id, station.id))
    .run()
  return { t, user, station, cookie, source }
}

describe('PATCH /api/app/settings musicOn', () => {
  it('off sends silence and keeps the stored source; on applies the stored source again; GET shows the flag', async () => {
    const { t, station, cookie, source } = await withPlaylist()
    const patch = (json: unknown) => t.req('/api/app/settings', { cookie, method: 'PATCH', json })
    const radio = async () =>
      (await (await t.req('/api/app/radio', { cookie })).json()) as { station: { musicOn: boolean; source: unknown } }
    expect((await radio()).station.musicOn).toBe(true)
    expect((await patch({ musicOn: false })).status).toBe(200)
    expect(t.engine.setSource).toHaveBeenLastCalledWith(station.id, { type: 'silence' })
    expect(t.db.select().from(stations).get()?.source).toBe(JSON.stringify(source))
    expect(t.db.select().from(stations).get()?.musicOn).toBe(false)
    const off = await radio()
    expect(off.station.musicOn).toBe(false)
    expect(off.station.source).toEqual(source)
    expect((await patch({ musicOn: true })).status).toBe(200)
    expect(t.engine.setSource).toHaveBeenLastCalledWith(station.id, expect.objectContaining({ type: 'queue' }))
    expect(t.db.select().from(stations).get()?.musicOn).toBe(true)
    expect((await radio()).station.musicOn).toBe(true)
  })

  it('an engine failure is 503 and the flag is not stored', async () => {
    const { t, cookie } = await withPlaylist()
    t.engine.setSource.mockRejectedValueOnce(new Error('down'))
    const res = await t.req('/api/app/settings', { cookie, method: 'PATCH', json: { musicOn: false } })
    expect(res.status).toBe(503)
    expect(t.db.select().from(stations).get()?.musicOn).toBe(true)
  })

  it('a source change while the music is off keeps silence on air', async () => {
    const { t, station, cookie } = await withPlaylist()
    await t.req('/api/app/settings', { cookie, method: 'PATCH', json: { musicOn: false } })
    const res = await t.req('/api/app/station/source', { cookie, method: 'PUT', json: { type: 'playlist', dir: '', order: 'shuffle' } })
    expect(res.status).toBe(200)
    expect(t.engine.setSource).toHaveBeenLastCalledWith(station.id, { type: 'silence' })
    expect(JSON.parse(t.db.select().from(stations).get()?.source as string)).toMatchObject({ type: 'playlist' })
  })

  it('next and previous are 409 not_skippable while the music is off', async () => {
    const { t, cookie } = await withPlaylist()
    await t.req('/api/app/settings', { cookie, method: 'PATCH', json: { musicOn: false } })
    for (const dir of ['next', 'previous']) {
      const res = await t.req(`/api/app/station/${dir}`, { cookie, method: 'POST' })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ error: 'not_skippable' })
    }
    expect(t.engine.skipMusic).not.toHaveBeenCalled()
  })
})

describe('learn mode while the music is off', () => {
  it('queues nothing', async () => {
    const { t, user, cookie } = await withPlaylist()
    t.db.update(users).set({ learnMode: 1, learnEvery: 1 }).where(eq(users.id, user.id)).run()
    await t.req('/api/app/settings', { cookie, method: 'PATCH', json: { musicOn: false } })
    t.engine.msgStates.mockResolvedValue([])
    await new LearnScheduler(t.deps).tick()
    expect(t.engine.pushMusic).not.toHaveBeenCalled()
    expect(t.db.select().from(learnPlays).all()).toHaveLength(0)
    await t.req('/api/app/settings', { cookie, method: 'PATCH', json: { musicOn: true } })
    await new LearnScheduler(t.deps).tick()
    expect(t.engine.pushMusic).toHaveBeenCalled()
  })
})
