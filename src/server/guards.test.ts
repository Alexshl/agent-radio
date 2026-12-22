// Tests of guards that nothing checked before: each fails when its guard is taken out.
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { messages } from './db/schema'
import { newId } from './lib/ids'
import { RateLimiter } from './lib/rate-limit'
import { PASSWORD, addUser, cookieOf, login, setup, userWithKey } from './test-utils'

describe('admin routes and CSRF', () => {
  it('reject a foreign Origin, a missing Origin and a foreign Sec-Fetch-Site, but not our own', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    const { user } = await addUser(t, 'u@x.io')
    const cookie = await login(t, 'admin@x.io')
    const invite = { email: 'new@x.io', role: 'user', days: 7 }
    for (const origin of ['https://evil.example', 'http://radio.test.evil.example', 'null']) {
      const res = await t.req('/api/admin/invites', { method: 'POST', cookie, json: invite, origin })
      expect(res.status, origin).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe('csrf')
    }
    expect((await t.req('/api/admin/invites', { method: 'POST', cookie, json: invite, origin: null })).status).toBe(403)
    expect(
      (
        await t.req('/api/admin/invites', {
          method: 'POST',
          cookie,
          json: invite,
          origin: null,
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
      ).status,
    ).toBe(403)
    // a state-changing admin call from another origin changes nothing
    const patch = await t.req(`/api/admin/users/${user.id}`, {
      method: 'PATCH',
      cookie,
      json: { disabled: true },
      origin: 'https://evil.example',
    })
    expect(patch.status).toBe(403)
    expect((await t.req('/api/auth/login', { method: 'POST', json: { email: 'u@x.io', password: PASSWORD } })).status).toBe(200)
    expect((await t.req('/api/admin/invites', { method: 'POST', cookie, json: invite })).status).toBe(201)
  })
})

describe('limits of the sign-in routes', () => {
  const hit = (t: ReturnType<typeof setup>, path: string, json: unknown) => t.req(path, { method: 'POST', json })
  const statuses = async (t: ReturnType<typeof setup>, path: string, json: unknown, n = 3) => {
    const out: number[] = []
    for (let i = 0; i < n; i++) out.push((await hit(t, path, json)).status)
    return out
  }

  it('app-token: the third try in the window is 429 with Retry-After', async () => {
    const t = setup({ authLimit: 2 })
    const body = { code: 'nope', verifier: 'v'.repeat(43) }
    expect(await statuses(t, '/api/auth/app-token', body)).toEqual([401, 401, 429])
    expect((await hit(t, '/api/auth/app-token', body)).headers.get('Retry-After')).toBeTruthy()
  })

  it('passkey options: the third try is 429', async () => {
    const t = setup({ authLimit: 2 })
    expect(await statuses(t, '/api/auth/passkey/options', {})).toEqual([200, 200, 429])
  })

  it('passkey login: the third try is 429, even when the body is nonsense', async () => {
    const t = setup({ authLimit: 2 })
    expect(await statuses(t, '/api/auth/passkey/login', {})).toEqual([400, 400, 429])
  })

  it('invite / reset links: accepting is limited, and the limits of the routes are separate', async () => {
    const t = setup({ authLimit: 2 })
    expect(await statuses(t, '/api/auth/link/sometoken', { password: 'a long enough password' })).toEqual([410, 410, 429])
    // the same address still has its own budget on the other routes
    expect((await hit(t, '/api/auth/passkey/options', {})).status).toBe(200)
  })
})

describe('RateLimiter window', () => {
  it('counts per key, blocks over the limit and starts a new window after windowMs', () => {
    let now = 1_000
    const l = new RateLimiter(2, 60_000, () => now)
    l.check('a')
    l.check('a')
    expect(() => l.check('a')).toThrowError(expect.objectContaining({ status: 429, headers: { 'Retry-After': '60' } }))
    // another key is free
    expect(() => l.check('b')).not.toThrow()
    now += 59_999
    expect(() => l.check('a')).toThrow()
    now += 1
    expect(() => l.check('a')).not.toThrow()
    expect(() => l.check('a')).not.toThrow()
    expect(() => l.check('a')).toThrow()
  })

  it('Retry-After is the time left of the window', () => {
    let now = 0
    const l = new RateLimiter(1, 60_000, () => now)
    l.check('a')
    now = 45_000
    expect(() => l.check('a')).toThrowError(expect.objectContaining({ headers: { 'Retry-After': '15' } }))
  })
})

describe('disabling a user', () => {
  it('ends their sessions and their API keys at once', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    const { user, token } = await userWithKey(t, 'u@x.io')
    const admin = await login(t, 'admin@x.io')
    const session = await login(t, 'u@x.io')
    const bearer = { headers: { Authorization: `Bearer ${token}` } }
    expect((await t.req('/api/auth/me', { cookie: session })).status).toBe(200)
    expect((await t.req('/api/status', bearer)).status).toBe(200)
    expect((await t.req(`/api/admin/users/${user.id}`, { method: 'PATCH', cookie: admin, json: { disabled: true } })).status).toBe(200)
    expect((await t.req('/api/auth/me', { cookie: session })).status).toBe(401)
    expect((await t.req('/api/status', bearer)).status).toBe(401)
    // they cannot sign in again, and enabling brings the key back (it was never revoked)
    expect((await t.req('/api/auth/login', { method: 'POST', json: { email: 'u@x.io', password: PASSWORD } })).status).toBe(401)
    await t.req(`/api/admin/users/${user.id}`, { method: 'PATCH', cookie: admin, json: { disabled: false } })
    expect((await t.req('/api/status', bearer)).status).toBe(200)
  })
})

describe('DELETE /api/app/voice/device', () => {
  it('ends only the own device, not the one of another user with the same id', async () => {
    const t = setup()
    const a = await addUser(t, 'a@x.io')
    const b = await addUser(t, 'b@x.io')
    const ca = await login(t, 'a@x.io')
    const cb = await login(t, 'b@x.io')
    expect((await t.req('/api/app/voice/next?device=phone&wait=0', { cookie: ca })).status).toBe(200)
    expect((await t.req('/api/app/voice/next?device=phone&wait=0', { cookie: cb })).status).toBe(200)
    expect(t.deps.devices.count(a.user.id)).toBe(1)
    expect(t.deps.devices.count(b.user.id)).toBe(1)
    expect((await t.req('/api/app/voice/device?device=phone', { method: 'DELETE', cookie: cb })).status).toBe(200)
    expect(t.deps.devices.count(b.user.id)).toBe(0)
    expect(t.deps.devices.count(a.user.id)).toBe(1)
    // without a session nothing happens
    expect((await t.req('/api/app/voice/device?device=phone', { method: 'DELETE' })).status).toBe(401)
    expect(t.deps.devices.count(a.user.id)).toBe(1)
    expect((await t.req('/api/app/voice/device', { method: 'DELETE', cookie: ca })).status).toBe(400)
  })
})

describe('POST /api/auth/password', () => {
  it('changes the password, keeps this session, ends the other ones; the old password stops working', async () => {
    const t = setup()
    await addUser(t, 'a@x.io')
    const here = await login(t, 'a@x.io')
    const other = await login(t, 'a@x.io')
    const next = 'a brand new password'
    const res = await t.req('/api/auth/password', { method: 'POST', cookie: here, json: { current: PASSWORD, password: next } })
    expect(res.status).toBe(200)
    const fresh = cookieOf(res)
    expect(fresh).toContain('ar_session=')
    expect((await t.req('/api/auth/me', { cookie: fresh })).status).toBe(200)
    expect((await t.req('/api/auth/me', { cookie: other })).status).toBe(401)
    expect((await t.req('/api/auth/me', { cookie: here })).status).toBe(401)
    expect((await t.req('/api/auth/login', { method: 'POST', json: { email: 'a@x.io', password: PASSWORD } })).status).toBe(401)
    expect((await t.req('/api/auth/login', { method: 'POST', json: { email: 'a@x.io', password: next } })).status).toBe(200)
  })

  it('refuses a wrong current password and a short new one, and changes nothing', async () => {
    const t = setup()
    await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    expect(
      (
        await t.req('/api/auth/password', {
          method: 'POST',
          cookie,
          json: { current: 'wrong wrong wrong', password: 'a brand new password' },
        })
      ).status,
    ).toBe(401)
    const short = await t.req('/api/auth/password', { method: 'POST', cookie, json: { current: PASSWORD, password: 'short' } })
    expect(short.status).toBe(400)
    expect(((await short.json()) as { error: string }).error).toBe('password_too_short')
    expect((await t.req('/api/auth/me', { cookie })).status).toBe(200)
    expect(
      (await t.req('/api/auth/password', { method: 'POST', json: { current: PASSWORD, password: 'a brand new password' } })).status,
    ).toBe(401)
  })
})

describe('GET /api/app/connect', () => {
  it('gives the public URL to a signed-in user and nothing to a stranger', async () => {
    const t = setup()
    await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    const res = await t.req('/api/app/connect', { cookie })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ publicUrl: 'http://radio.test' })
    expect((await t.req('/api/app/connect')).status).toBe(401)
  })
})

describe('POST /api/app/history/:id/synthesize', () => {
  const addVoiceMessage = (t: ReturnType<typeof setup>, userId: string) => {
    const id = newId()
    t.db
      .insert(messages)
      .values({
        id,
        userId,
        session: 's',
        host: null,
        text: 'hello',
        status: 'skipped',
        clipPath: null,
        type: 'voice',
        createdAt: new Date().toISOString(),
      })
      .run()
    return id
  }

  it('synthesizes the own message, and a message of another user is 404 with nothing synthesized', async () => {
    const t = setup()
    const { user } = await addUser(t, 'a@x.io')
    await addUser(t, 'b@x.io')
    const id = addVoiceMessage(t, user.id)
    const cookieB = await login(t, 'b@x.io')
    const foreign = await t.req(`/api/app/history/${id}/synthesize`, { method: 'POST', cookie: cookieB })
    expect(foreign.status).toBe(404)
    expect(t.makeClip).not.toHaveBeenCalled()
    expect(t.db.select().from(messages).where(eq(messages.id, id)).get()?.clipPath).toBeNull()
    expect((await t.req(`/api/app/history/${id}/synthesize`, { method: 'POST' })).status).toBe(401)

    const cookieA = await login(t, 'a@x.io')
    const own = await t.req(`/api/app/history/${id}/synthesize`, { method: 'POST', cookie: cookieA })
    expect(own.status).toBe(200)
    expect(t.makeClip).toHaveBeenCalledTimes(1)
    expect(t.db.select().from(messages).where(eq(messages.id, id)).get()?.clipPath).toBeTruthy()
  })
})
