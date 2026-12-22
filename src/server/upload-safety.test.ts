// Uploads that die half way, a nearly full disk, replay files and the per-user limits of replays and voice replies.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from './lib/http'

// controllable pieces of the filesystem
const fsState = vi.hoisted(() => ({ freeBytes: null as number | null, linkError: null as string | null, writeError: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    statfsSync: (...a: Parameters<typeof actual.statfsSync>) => {
      if (fsState.freeBytes === null) return actual.statfsSync(...a)
      return { bavail: fsState.freeBytes, bsize: 1, blocks: 1e12 } as never
    },
    linkSync: (...a: Parameters<typeof actual.linkSync>) => {
      if (fsState.linkError) throw Object.assign(new Error(fsState.linkError), { code: fsState.linkError })
      return actual.linkSync(...a)
    },
    createWriteStream: (...a: Parameters<typeof actual.createWriteStream>) => {
      const s = actual.createWriteStream(...a)
      // the disk fails on the first write (the file itself exists by then)
      if (fsState.writeError) s._write = (_c, _e, cb) => cb(new Error('EIO: disk error'))
      return s
    },
  }
})

const { receiveUpload } = await import('./routes/api')
const { cleanup } = await import('./retention')
const { messages } = await import('./db/schema')
const { newId } = await import('./lib/ids')
const { addUser, login, setup, userWithKey } = await import('./test-utils')
type T = ReturnType<typeof setup>

const unhandled: unknown[] = []
const onUnhandled = (e: unknown) => unhandled.push(e)
beforeEach(() => {
  unhandled.length = 0
  fsState.freeBytes = null
  fsState.linkError = null
  fsState.writeError = false
  process.on('unhandledRejection', onUnhandled)
})
afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
})
const settle = () => new Promise((r) => setTimeout(r, 100))

const BOUNDARY = 'XBOUND'
const HEAD = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`
const TAIL = `\r\n--${BOUNDARY}--\r\n`
const enc = new TextEncoder()

// a request whose body is the given chunks; `end` = how the stream finishes
function multipart(chunks: string[], end: 'close' | 'error') {
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const ch of chunks) {
        c.enqueue(enc.encode(ch))
        await new Promise((r) => setTimeout(r, 10))
      }
      if (end === 'close') c.close()
      else c.error(new Error('client went away'))
    },
  })
  return new Request('http://radio.test/x', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body,
    duplex: 'half',
  } as RequestInit)
}

function dirOf() {
  const t = setup()
  return { t, dir: join(t.dir, 'up') }
}
const filesIn = (dir: string) => (existsSync(dir) ? readdirSync(dir) : [])

describe('receiveUpload: an upload that dies half way', () => {
  it('a truncated body is a 400, the partial file is removed and nothing is left unhandled', async () => {
    const { dir } = dirOf()
    const err = await receiveUpload(multipart([HEAD, 'x'.repeat(5000)], 'close'), dir, 1e6).catch((e) => e)
    expect(err).toBeInstanceOf(HttpError)
    expect(err).toMatchObject({ status: 400, code: 'invalid_body' })
    await settle()
    expect(unhandled).toEqual([])
    expect(filesIn(dir)).toEqual([])
  })

  it('a client that aborts in the middle of the file: same', async () => {
    const { dir } = dirOf()
    const err = await receiveUpload(multipart([HEAD, 'x'.repeat(5000), 'y'.repeat(5000)], 'error'), dir, 1e6).catch((e) => e)
    expect(err).toMatchObject({ status: 400, code: 'invalid_body' })
    await settle()
    expect(unhandled).toEqual([])
    expect(filesIn(dir)).toEqual([])
  })

  it('a disk error while writing: 400, no unhandled rejection, the file is gone', async () => {
    const { dir } = dirOf()
    fsState.writeError = true
    const err = await receiveUpload(multipart([HEAD, 'x'.repeat(5000), TAIL], 'close'), dir, 1e6).catch((e) => e)
    expect(err).toMatchObject({ status: 400, code: 'invalid_body' })
    await settle()
    expect(unhandled).toEqual([])
    expect(filesIn(dir)).toEqual([])
  })

  it('a complete upload still works', async () => {
    const { dir } = dirOf()
    const up = await receiveUpload(multipart([HEAD, 'abc', TAIL], 'close'), dir, 1e6)
    expect(readFileSync(up.file, 'utf8')).toBe('abc')
    expect(up.filename).toBe('a.mp3')
  })
})

describe('/api/station/*: 64 KB of JSON at most', () => {
  it('a bigger body is a 413 before anything is read, a small one goes on', async () => {
    const t = setup()
    const { token } = await userWithKey(t, 'a@x.io')
    const put = (json: unknown) =>
      t.req('/api/station/source', { method: 'PUT', json, headers: { Authorization: `Bearer ${token}` }, origin: null })
    const big = await put({ type: 'silence', pad: 'x'.repeat(70 * 1024) })
    expect(big.status).toBe(413)
    expect(await big.json()).toMatchObject({ error: 'payload_too_large' })
    expect((await put({ type: 'silence' })).status).toBe(200)
  })
})

describe('a nearly full disk', () => {
  it('/api/play refuses the upload (507) before it is read', async () => {
    const t = setup({ listeners: 1 })
    const { token } = await userWithKey(t, 'a@x.io')
    fsState.freeBytes = 10 * 1024 * 1024
    const form = new FormData()
    form.set('file', new File(['x'.repeat(100)], 'a.mp3', { type: 'audio/mpeg' }))
    const res = await t.req('/api/play', { method: 'POST', body: form, origin: null, headers: { Authorization: `Bearer ${token}` } })
    expect(res.status).toBe(507)
    expect(await res.json()).toMatchObject({ error: 'disk_full' })
    expect(t.media.probe).not.toHaveBeenCalled()
    fsState.freeBytes = null
    expect(
      (await t.req('/api/play', { method: 'POST', body: form, origin: null, headers: { Authorization: `Bearer ${token}` } })).status,
    ).toBe(200)
  })

  it('voice replies (both routes) are refused with 507 too', async () => {
    const stt = { available: true, transcribe: vi.fn(async () => 'привіт') }
    const t = setup({ stt })
    const { token } = await userWithKey(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    const said = await t.req('/api/say', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      json: { session: 's', text: 'hi', claude_session: 'abc-123' },
    })
    const id = ((await said.json()) as { id: string }).id
    fsState.freeBytes = 10 * 1024 * 1024
    const form = () => {
      const f = new FormData()
      f.set('audio', new File(['voice'], 'r.webm', { type: 'audio/webm' }))
      return f
    }
    for (const path of [`/api/app/messages/${id}/reply`, '/api/app/replies']) {
      const res = await t.req(path, { method: 'POST', body: form(), cookie })
      expect(res.status).toBe(507)
    }
    expect(stt.transcribe).not.toHaveBeenCalled()
    expect(filesIn(join(t.config.dataDir, 'replies'))).toEqual([])
  })
})

describe('replay files', () => {
  function seed(t: T, userId: string, ageDays = 0) {
    const id = newId()
    const clip = join(t.dir, `${id}.mp3`)
    writeFileSync(clip, 'clip-bytes')
    const when = new Date(Date.now() - ageDays * 86400_000)
    utimesSync(clip, when, when)
    t.db
      .insert(messages)
      .values({
        id,
        userId,
        session: 's',
        text: 'hello',
        status: 'aired',
        clipPath: clip,
        type: 'voice',
        createdAt: new Date().toISOString(),
      })
      .run()
    return { id, clip }
  }
  const replayedClip = (t: T, body: { ids: string[] }) =>
    (t.db.$client.prepare('select clip_path from messages where id = ?').get(body.ids[0]) as { clip_path: string }).clip_path

  it('is a hard link: no copy of the bytes, and removing one name leaves the other', async () => {
    const t = setup()
    const { user } = await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    const m = seed(t, user.id)
    const res = await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: m.id } })
    const body = (await res.json()) as { ids: string[] }
    const copy = replayedClip(t, body)
    expect(statSync(copy).ino).toBe(statSync(m.clip).ino)
    // the original clip goes (clip retention, a delete): the replay keeps its file, and the other way round
    unlinkSync(m.clip)
    expect(readFileSync(copy, 'utf8')).toBe('clip-bytes')
    const again = seed(t, user.id)
    const second = (await (await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: again.id } })).json()) as {
      ids: string[]
    }
    const copy2 = replayedClip(t, second)
    unlinkSync(copy2)
    expect(readFileSync(again.clip, 'utf8')).toBe('clip-bytes')
  })

  it('an old original does not take the replay down with it: the hourly sweep goes by the age of the file', async () => {
    const t = setup()
    const { user } = await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    mkdirSync(join(t.config.sharedDir, 'clips'), { recursive: true })
    const m = seed(t, user.id, 6.5)
    const body = (await (await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: m.id } })).json()) as {
      ids: string[]
    }
    const copy = replayedClip(t, body)
    // the sweep runs a day later: the original is 7.5 days old, the replay was made a day ago
    cleanup(t.db, t.config, Date.now() + 86400_000)
    expect(existsSync(copy)).toBe(true)
  })

  it('a filesystem that cannot link (EXDEV, EPERM): the file is copied', async () => {
    for (const code of ['EXDEV', 'EPERM']) {
      const t = setup()
      const { user } = await addUser(t, 'a@x.io')
      const cookie = await login(t, 'a@x.io')
      const m = seed(t, user.id)
      fsState.linkError = code
      const res = await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: m.id } })
      expect(res.status).toBe(200)
      const copy = replayedClip(t, (await res.json()) as { ids: string[] })
      expect(readFileSync(copy, 'utf8')).toBe('clip-bytes')
      expect(statSync(copy).ino).not.toBe(statSync(m.clip).ino)
    }
  })

  it('an error other than "cannot link" is not hidden, and a copy needs room on the disk (507)', async () => {
    const t = setup()
    const { user } = await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    const m = seed(t, user.id)
    fsState.linkError = 'EXDEV'
    fsState.freeBytes = 10 * 1024 * 1024
    const res = await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: m.id } })
    expect(res.status).toBe(507)
    fsState.linkError = 'EIO'
    fsState.freeBytes = null
    expect((await t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id: m.id } })).status).toBe(500)
  })
})

describe('per-user limits', () => {
  it('replays: 429 over the limit of the minute, per user, on the app route', async () => {
    const t = setup({ env: { REPLAY_RATE_PER_MIN: '2' } })
    const a = await addUser(t, 'a@x.io')
    await addUser(t, 'b@x.io')
    const ca = await login(t, 'a@x.io')
    const cb = await login(t, 'b@x.io')
    const seedMsg = (userId: string) => {
      const id = newId()
      const clip = join(t.dir, `${id}.mp3`)
      writeFileSync(clip, 'x')
      t.db
        .insert(messages)
        .values({
          id,
          userId,
          session: 's',
          text: 't',
          status: 'aired',
          clipPath: clip,
          type: 'voice',
          createdAt: new Date().toISOString(),
        })
        .run()
      return id
    }
    const id = seedMsg(a.user.id)
    const replay = (cookie: string) => t.req('/api/app/history/replay', { method: 'POST', cookie, json: { id } })
    expect((await replay(ca)).status).toBe(200)
    expect((await replay(ca)).status).toBe(200)
    const limited = await replay(ca)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
    // another user is not affected (its own message: the id is not shared)
    const idB = seedMsg((t.db.$client.prepare("select id from users where email = 'b@x.io'").get() as { id: string }).id)
    expect((await t.req('/api/app/history/replay', { method: 'POST', cookie: cb, json: { id: idB } })).status).toBe(200)
  })

  it('voice replies: 429 over the limit, per user', async () => {
    const stt = { available: true, transcribe: vi.fn(async () => 'привіт') }
    const t = setup({ stt, env: { REPLY_RATE_PER_MIN: '2' } })
    await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    const post = () => {
      const f = new FormData()
      f.set('audio', new File(['voice'], 'r.webm', { type: 'audio/webm' }))
      return t.req('/api/app/replies', { method: 'POST', body: f, cookie })
    }
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(429)
    expect(stt.transcribe).toHaveBeenCalledTimes(2)
  })
})
