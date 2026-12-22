import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { closeStale } from './delivery'
import { cleanup } from './retention'
import { createStt } from './stt'
import { addUser, login, setup, userWithKey } from './test-utils'
import type { T } from './test-utils'

const HOUR = 3600_000
const SID = 'abc-123-def'

function fakeStt(impl: (file: string) => Promise<string> = async () => 'привіт світ') {
  const transcribe = vi.fn(impl)
  return { available: true, transcribe }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

async function say(t: T, token: string, claude_session: string | undefined = SID) {
  const res = await t.req('/api/say', {
    method: 'POST',
    headers: bearer(token),
    json: { session: 's1', text: 'Готово, перевір', ...(claude_session ? { claude_session } : {}) },
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { id: string }).id
}

function dictate(t: T, cookie: string, messageId: string, name = 'r.webm') {
  const form = new FormData()
  form.set('audio', new File(['voice-bytes'], name, { type: 'audio/webm' }))
  return t.req(`/api/app/messages/${messageId}/reply`, { method: 'POST', body: form, cookie })
}

async function ready(stt = fakeStt()) {
  const t = setup({ stt })
  const { token, user } = await userWithKey(t, 'a@x.io')
  const cookie = await login(t, 'a@x.io')
  return { t, token, user, cookie, stt }
}

const send = (t: T, cookie: string, rid: string, json?: { text: string }) =>
  t.req(`/api/app/replies/${rid}/send`, { method: 'POST', cookie, ...(json ? { json } : { json: {} }) })

// dictate + press Send: the reply is 'new' and the session can fetch it
async function dictated(t: T, cookie: string, messageId: string) {
  const rid = ((await (await dictate(t, cookie, messageId)).json()) as { id: string }).id
  expect((await send(t, cookie, rid)).status).toBe(200)
  return rid
}

const get = (t: T, token: string, qs: string) => t.req(`/api/replies?${qs}`, { headers: bearer(token) })

describe('claude_session on messages', () => {
  it('say stores it and the history only tells canReply', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    const plain = await say(t, token, '')
    const row = t.db.$client.prepare('select claude_session from messages where id = ?').get(id) as { claude_session: string }
    expect(row.claude_session).toBe(SID)
    const res = await t.req('/api/app/history', { cookie })
    const body = await res.text()
    expect(body).not.toContain(SID)
    const msgs = (JSON.parse(body) as { messages: { id: string; canReply: boolean }[] }).messages
    expect(msgs.find((m) => m.id === id)?.canReply).toBe(true)
    expect(msgs.find((m) => m.id === plain)?.canReply).toBe(false)
  })

  it('rejects a malformed id', async () => {
    const { t, token } = await ready()
    for (const bad of ['a b', 'x'.repeat(101), 'a/b']) {
      const res = await t.req('/api/say', {
        method: 'POST',
        headers: bearer(token),
        json: { session: 's', text: 'hi', claude_session: bad },
      })
      expect(res.status).toBe(400)
    }
  })

  it('play stores it too', async () => {
    const { t, token } = await ready()
    const form = new FormData()
    form.set('file', new File(['x'.repeat(100)], 'mix.mp3'))
    form.set('claude_session', SID)
    const res = await t.req('/api/play', { method: 'POST', body: form, origin: null, headers: bearer(token) })
    expect(res.status).toBe(200)
    const row = t.db.$client.prepare('select claude_session from messages').get() as { claude_session: string }
    expect(row.claude_session).toBe(SID)
  })
})

describe('voice reply from the browser', () => {
  it('transcribes, stores the audio and lists the reply', async () => {
    const { t, token, cookie, stt } = await ready()
    const id = await say(t, token)
    const res = await dictate(t, cookie, id)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; status: string; text: string }
    expect(body).toMatchObject({ status: 'draft', text: 'привіт світ' })
    expect(stt.transcribe).toHaveBeenCalledTimes(1)
    expect(existsSync(join(t.config.dataDir, 'replies', `${body.id}.webm`))).toBe(true)
    const list = await t.req(`/api/app/messages/${id}/replies`, { cookie })
    const j = (await list.json()) as { replies: { id: string; status: string; text: string; deliveredAt: string | null }[] }
    expect(j.replies).toHaveLength(1)
    expect(j.replies[0]).toMatchObject({ id: body.id, status: 'draft', text: 'привіт світ', deliveredAt: null })
  })

  it('keeps the audio on a failure and a retry fixes it', async () => {
    let fail = true
    const { t, token, cookie, stt } = await ready(
      fakeStt(async () => {
        if (fail) throw new Error('whisper is down')
        return 'second try'
      }),
    )
    const id = await say(t, token)
    const first = (await (await dictate(t, cookie, id)).json()) as { id: string; status: string; error: string }
    expect(first).toMatchObject({ status: 'failed', error: 'whisper is down' })
    expect(existsSync(join(t.config.dataDir, 'replies', `${first.id}.webm`))).toBe(true)
    fail = false
    const retry = await t.req(`/api/app/replies/${first.id}/retry`, { method: 'POST', cookie })
    expect(await retry.json()).toMatchObject({ status: 'draft', text: 'second try' })
    expect(stt.transcribe).toHaveBeenCalledTimes(2)
    // a good reply cannot be retried
    expect((await t.req(`/api/app/replies/${first.id}/retry`, { method: 'POST', cookie })).status).toBe(409)
  })

  it('a reply that was being transcribed when the app restarted becomes failed: retry and delete work again', async () => {
    const { t, token, user, cookie } = await ready()
    const id = await say(t, token)
    const audio = join(t.config.dataDir, 'replies', 'stuck.webm')
    mkdirSync(join(t.config.dataDir, 'replies'), { recursive: true })
    writeFileSync(audio, 'voice-bytes')
    const row = (rid: string, status: string) =>
      t.db.$client
        .prepare(
          'insert into replies (id, user_id, message_id, claude_session, audio_path, status, created_at) values (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(rid, user.id, id, SID, audio, status, new Date().toISOString())
    row('stuck', 'transcribing')
    row('stuck2', 'transcribing')
    row('fine', 'draft')
    // still transcribing: nothing can be done with it
    expect((await t.req('/api/app/replies/stuck/retry', { method: 'POST', cookie })).status).toBe(409)
    expect((await t.req('/api/app/replies/stuck2', { method: 'DELETE', cookie })).status).toBe(409)
    closeStale(t.db)
    const statusOf = (rid: string) =>
      (t.db.$client.prepare('select status from replies where id = ?').get(rid) as { status: string }).status
    expect([statusOf('stuck'), statusOf('stuck2'), statusOf('fine')]).toEqual(['failed', 'failed', 'draft'])
    expect(await (await t.req('/api/app/replies/stuck/retry', { method: 'POST', cookie })).json()).toMatchObject({ status: 'draft' })
    expect((await t.req('/api/app/replies/stuck2', { method: 'DELETE', cookie })).status).toBe(200)
  })

  it('an empty transcript counts as a failure', async () => {
    const { t, token, cookie } = await ready(fakeStt(async () => ''))
    const id = await say(t, token)
    expect(await (await dictate(t, cookie, id)).json()).toMatchObject({ status: 'failed' })
  })

  it('a draft is not delivered until Send; edit and cancel work before delivery', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    const rid = ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    // the draft is invisible to the agent
    expect(((await (await get(t, token, `session=${SID}`)).json()) as { replies: unknown[] }).replies).toEqual([])
    const patch = await t.req(`/api/app/replies/${rid}`, { method: 'PATCH', json: { text: 'fixed' }, cookie })
    expect(await patch.json()).toMatchObject({ status: 'draft', text: 'fixed' })
    const sent = await send(t, cookie, rid, { text: 'fixed again' })
    expect(await sent.json()).toMatchObject({ status: 'new', text: 'fixed again' })
    // 'new' can still be edited, but not sent twice
    expect(await (await t.req(`/api/app/replies/${rid}`, { method: 'PATCH', json: { text: 'fixed 3' }, cookie })).json()).toMatchObject({
      status: 'new',
    })
    expect((await send(t, cookie, rid)).status).toBe(409)
    const got = await get(t, token, `session=${SID}`)
    expect(((await got.json()) as { replies: { text: string }[] }).replies[0]?.text).toBe('fixed 3')
    expect((await t.req(`/api/app/replies/${rid}`, { method: 'PATCH', json: { text: 'late' }, cookie })).status).toBe(409)
    expect((await t.req(`/api/app/replies/${rid}`, { method: 'DELETE', cookie })).status).toBe(409)

    // cancel: a draft, a sent ('new') reply and a failed one
    const rid2 = ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    expect(await (await t.req(`/api/app/replies/${rid2}`, { method: 'DELETE', cookie })).json()).toMatchObject({ status: 'cancelled' })
    expect((await send(t, cookie, rid2)).status).toBe(409)
    const rid3 = await dictated(t, cookie, id)
    expect(await (await t.req(`/api/app/replies/${rid3}`, { method: 'DELETE', cookie })).json()).toMatchObject({ status: 'cancelled' })
    expect(((await (await get(t, token, `session=${SID}`)).json()) as { replies: unknown[] }).replies).toEqual([])
  })

  it('a failed reply can be cancelled', async () => {
    const { t, token, cookie } = await ready(fakeStt(async () => ''))
    const id = await say(t, token)
    const rid = ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    expect(await (await t.req(`/api/app/replies/${rid}`, { method: 'DELETE', cookie })).json()).toMatchObject({ status: 'cancelled' })
  })

  it('refuses messages without a Claude session, foreign messages and a missing STT', async () => {
    const { t, token, cookie } = await ready()
    const plain = await say(t, token, '')
    expect((await dictate(t, cookie, plain)).status).toBe(409)
    expect((await dictate(t, cookie, 'nope')).status).toBe(404)

    const id = await say(t, token)
    await addUser(t, 'b@x.io')
    const other = await login(t, 'b@x.io')
    expect((await dictate(t, other, id)).status).toBe(404)
    const rid = ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    expect((await t.req(`/api/app/replies/${rid}`, { method: 'PATCH', json: { text: 'x' }, cookie: other })).status).toBe(404)
    expect((await t.req(`/api/app/replies/${rid}`, { method: 'DELETE', cookie: other })).status).toBe(404)
    expect((await send(t, other, rid)).status).toBe(404)
    expect((await t.req(`/api/app/replies/${rid}/retry`, { method: 'POST', cookie: other })).status).toBe(404)
    expect((await t.req(`/api/app/messages/${id}/replies`, { cookie: other })).status).toBe(404)
    // the agent of another user does not see it either
    const { token: tokenB } = await userWithKey(t, 'c@x.io')
    expect(((await (await get(t, tokenB, `session=${SID}`)).json()) as { replies: unknown[] }).replies).toEqual([])

    const t2 = setup()
    const k = await userWithKey(t2, 'a@x.io')
    const c2 = await login(t2, 'a@x.io')
    const id2 = await say(t2, k.token)
    expect((await dictate(t2, c2, id2)).status).toBe(503)
  })

  it('rejects a wrong file type', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    expect((await dictate(t, cookie, id, 'r.exe')).status).toBe(415)
  })
})

describe('GET /api/replies', () => {
  it('needs the key and a valid session', async () => {
    const { t, token } = await ready()
    expect((await t.req(`/api/replies?session=${SID}`)).status).toBe(401)
    expect((await get(t, token, '')).status).toBe(400)
    expect((await get(t, token, `session=${SID}&wait=500`)).status).toBe(400)
  })

  it('returns a reply once, with the text of the message it answers', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    await dictated(t, cookie, id)
    const first = (await (await get(t, token, `session=${SID}&wait=5`)).json()) as {
      replies: { text: string; messageText: string; createdAt: string }[]
    }
    expect(first.replies).toHaveLength(1)
    expect(first.replies[0]).toMatchObject({ text: 'привіт світ', messageText: 'Готово, перевір' })
    const row = t.db.$client.prepare('select status, delivered_at from replies').get() as { status: string; delivered_at: string }
    expect(row.status).toBe('delivered')
    expect(row.delivered_at).toBeTruthy()
    expect(((await (await get(t, token, `session=${SID}`)).json()) as { replies: unknown[] }).replies).toEqual([])
    // another session id gets nothing
    expect(((await (await get(t, token, 'session=other')).json()) as { replies: unknown[] }).replies).toEqual([])
  })

  it('wakes up when a reply arrives during the wait', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    const pending = get(t, token, `session=${SID}&wait=30`)
    await new Promise((r) => setTimeout(r, 50))
    // a draft does not wake the poll, Send does
    const rid = ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    await send(t, cookie, rid)
    const res = await pending
    expect(((await res.json()) as { replies: { text: string }[] }).replies[0]?.text).toBe('привіт світ')
  })

  it('answers an empty list when the wait runs out', async () => {
    const { t, token } = await ready()
    const started = Date.now()
    const res = await get(t, token, `session=${SID}&wait=1`)
    expect(await res.json()).toEqual({ replies: [] })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
  })
})

describe('stt client', () => {
  const cfg = (extra: { sttUrl?: string | null; sttToken?: string | null } = {}) => ({
    sttUrl: 'http://stt.test:8080',
    sttToken: null,
    ffmpegBin: 'ffmpeg',
    ...extra,
  })
  const convert = async (_i: string, out: string) => {
    writeFileSync(out, 'wav')
  }

  it('posts the wav to /inference with the token and returns the text', async () => {
    const f = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ text: ' hello ' }))
    const stt = createStt(cfg({ sttToken: 'tok' }), f as unknown as typeof fetch, convert)
    expect(stt.available).toBe(true)
    expect(await stt.transcribe('/x/in.webm')).toBe('hello')
    const [url, init] = f.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://stt.test:8080/inference')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    const form = init.body as FormData
    expect(form.get('response_format')).toBe('json')
    expect(form.get('temperature')).toBe('0')
    expect(form.get('file')).toBeInstanceOf(Blob)
  })

  it('is unavailable without STT_URL and fails on a server error', async () => {
    expect(createStt(cfg({ sttUrl: null }), fetch, convert).available).toBe(false)
    const bad = createStt(cfg(), (async () => new Response('x', { status: 500 })) as unknown as typeof fetch, convert)
    await expect(bad.transcribe('/x/in.webm')).rejects.toThrow('500')
  })
})

describe('cleanup of replies', () => {
  it('expires new replies after 24 h and removes audio after 7 days', async () => {
    const { t, token, cookie } = await ready()
    const id = await say(t, token)
    const mk = async () => ((await (await dictate(t, cookie, id)).json()) as { id: string }).id
    const [a, b, c, d] = [await mk(), await mk(), await mk(), await mk()]
    await send(t, cookie, a)
    await send(t, cookie, c)
    const dir = join(t.config.dataDir, 'replies')
    mkdirSync(dir, { recursive: true })
    const set = t.db.$client.prepare('update replies set created_at = ? where id = ?')
    set.run(new Date(Date.now() - 25 * HOUR).toISOString(), a)
    set.run(new Date(Date.now() - 8 * 24 * HOUR).toISOString(), b)
    set.run(new Date(Date.now() - 25 * HOUR).toISOString(), d)
    cleanup(t.db, t.config)
    const st = (rid: string) =>
      t.db.$client.prepare('select status, audio_path from replies where id = ?').get(rid) as { status: string; audio_path: string | null }
    expect(st(a).status).toBe('expired')
    expect(st(a).audio_path).not.toBeNull()
    expect(st(b)).toMatchObject({ status: 'expired', audio_path: null })
    expect(existsSync(join(dir, `${b}.webm`))).toBe(false)
    expect(existsSync(join(dir, `${a}.webm`))).toBe(true)
    expect(st(c).status).toBe('new')
    // an old draft expires too
    expect(st(d).status).toBe('expired')
    // an expired reply is no longer delivered
    const got = (await (await get(t, token, `session=${SID}`)).json()) as { replies: { id: string }[] }
    expect(got.replies.map((r) => r.id)).toEqual([c])
  })
})
