// Sign-in and password-change limits, the client address rules and the access log mask.
import { describe, expect, it } from 'vitest'
import { loggedPath } from './app'
import { clientIp, ipBucket } from './lib/auth'
import { ConcurrencyGate } from './lib/rate-limit'
import { PASSWORD, addUser, login, setup } from './test-utils'

const wrong = (t: ReturnType<typeof setup>, email: string, extra: { headers?: Record<string, string>; peer?: string } = {}) =>
  t.req('/api/auth/login', { method: 'POST', json: { email, password: 'wrong wrong wrong' }, ...extra })

describe('login limits', () => {
  it('limits one address across many emails (a new email does not buy a fresh budget)', async () => {
    const t = setup({ loginIpLimit: 3, env: { TRUST_PROXY: '1' } })
    const ip = { 'cf-connecting-ip': '5.5.5.5' }
    for (const e of ['a@x.io', 'b@x.io', 'c@x.io']) expect((await wrong(t, e, { headers: ip })).status).toBe(401)
    const blocked = await wrong(t, 'd@x.io', { headers: ip })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    // another address is not affected
    expect((await wrong(t, 'd@x.io', { headers: { 'cf-connecting-ip': '6.6.6.6' } })).status).toBe(401)
  })

  it('counts an IPv6 /64 as one client', async () => {
    const t = setup({ loginIpLimit: 2, env: { TRUST_PROXY: '1' } })
    const from = (ip: string) => ({ 'cf-connecting-ip': ip })
    expect((await wrong(t, 'a@x.io', { headers: from('2001:db8:1:2::1') })).status).toBe(401)
    expect((await wrong(t, 'b@x.io', { headers: from('2001:db8:1:2:aaaa:bbbb:cccc:dddd') })).status).toBe(401)
    expect((await wrong(t, 'c@x.io', { headers: from('2001:db8:1:2:1::9') })).status).toBe(429)
    expect((await wrong(t, 'c@x.io', { headers: from('2001:db8:1:3::1') })).status).toBe(401)
    expect(ipBucket('2001:db8:1:2::1')).toBe(ipBucket('2001:db8:1:2:ffff::1'))
    expect(ipBucket('::ffff:1.2.3.4')).toBe('1.2.3.4')
  })

  it('limits one email across addresses, but only far above the per-address budget', async () => {
    const t = setup({ authLimit: 2, loginEmailLimit: 5, env: { TRUST_PROXY: '1' } })
    await addUser(t, 'owner@x.io')
    const from = (n: number) => ({ 'cf-connecting-ip': `7.7.7.${n}` })
    for (let i = 1; i <= 5; i++) expect((await wrong(t, 'owner@x.io', { headers: from(i) })).status).toBe(401)
    const blocked = await wrong(t, 'owner@x.io', { headers: from(6) })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    // the email is matched without regard to case
    expect((await wrong(t, 'OWNER@x.io', { headers: from(7) })).status).toBe(429)
    // other emails are fine
    expect((await wrong(t, 'other@x.io', { headers: from(8) })).status).toBe(401)
  })

  it('the default budgets: the email limit is ten times the IP + email limit, and one address cannot reach it', () => {
    const t = setup()
    const probe = (l: unknown) => (l as { limit: number }).limit
    expect(probe(t.deps.authLimiter)).toBe(10)
    expect(probe(t.deps.loginEmailLimiter)).toBe(100)
    expect(probe(t.deps.loginIpLimiter)).toBeLessThan(probe(t.deps.loginEmailLimiter))
  })

  it('answers 429 + Retry-After when too many password checks run at once', async () => {
    const t = setup({ passwordGate: new ConcurrencyGate(1, 0), authLimit: 100, loginIpLimit: 100, loginEmailLimit: 100 })
    await addUser(t, 'a@x.io')
    const results = await Promise.all(Array.from({ length: 6 }, () => wrong(t, 'a@x.io')))
    const statuses = results.map((r) => r.status)
    expect(statuses).toContain(401)
    const refused = results.find((r) => r.status === 429)
    expect(refused).toBeDefined()
    expect(refused?.headers.get('Retry-After')).toBeTruthy()
    // once the burst is over the login works again
    expect((await t.req('/api/auth/login', { method: 'POST', json: { email: 'a@x.io', password: PASSWORD } })).status).toBe(200)
  })
})

describe('ConcurrencyGate', () => {
  it('runs at most `max` jobs, queues `queue` more, refuses the rest', async () => {
    const gate = new ConcurrencyGate(2, 2)
    let running = 0
    let peak = 0
    const release: Array<() => void> = []
    const job = () =>
      gate.run(async () => {
        running++
        peak = Math.max(peak, running)
        await new Promise<void>((r) => release.push(r))
        running--
      })
    const jobs = [job(), job(), job(), job()]
    await Promise.resolve()
    expect(running).toBe(2)
    await expect(job()).rejects.toMatchObject({ status: 429, headers: { 'Retry-After': '2' } })
    while (release.length) {
      release.shift()?.()
      await new Promise((r) => setTimeout(r, 0))
    }
    await Promise.all(jobs)
    expect(peak).toBe(2)
    // the slots are free again
    await expect(gate.run(async () => 'ok')).resolves.toBe('ok')
  })

  it('frees the slot when a job throws', async () => {
    const gate = new ConcurrencyGate(1, 0)
    await expect(gate.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await expect(gate.run(async () => 'ok')).resolves.toBe('ok')
  })
})

describe('password change limit', () => {
  it('limits the attempts per user, and not the other users', async () => {
    const t = setup({ passwordLimit: 3 })
    await addUser(t, 'a@x.io')
    await addUser(t, 'b@x.io')
    const a = await login(t, 'a@x.io')
    const b = await login(t, 'b@x.io')
    const change = (cookie: string) =>
      t.req('/api/auth/password', { method: 'POST', cookie, json: { current: 'not the password!!', password: 'a brand new password' } })
    for (let i = 0; i < 3; i++) expect((await change(a)).status).toBe(401)
    const blocked = await change(a)
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    expect((await change(b)).status).toBe(401)
  })
})

describe('clientIp', () => {
  const ipOf = async (opts: { trust?: boolean; peer?: string; headers?: Record<string, string> }) => {
    const t = setup({ env: opts.trust ? { TRUST_PROXY: '1' } : {} })
    const { Hono } = await import('hono')
    const app = new Hono()
    app.get('/ip', (c) => c.text(clientIp(c, t.config)))
    const env = opts.peer ? { incoming: { socket: { remoteAddress: opts.peer } } } : undefined
    return (await app.request('http://radio.test/ip', { headers: opts.headers }, env)).text()
  }

  it('without TRUST_PROXY: X-Real-IP counts only from a private or loopback peer (the front)', async () => {
    expect(await ipOf({ peer: '172.18.0.5', headers: { 'x-real-ip': '203.0.113.9' } })).toBe('203.0.113.9')
    expect(await ipOf({ peer: '127.0.0.1', headers: { 'x-real-ip': '203.0.113.9' } })).toBe('203.0.113.9')
    expect(await ipOf({ peer: '::ffff:10.1.2.3', headers: { 'x-real-ip': '2001:db8::1' } })).toBe('2001:db8::1')
    expect(await ipOf({ peer: 'fd00::5', headers: { 'x-real-ip': '203.0.113.9' } })).toBe('203.0.113.9')
  })

  it('without TRUST_PROXY: a public peer cannot forge any header', async () => {
    const forged = { 'x-real-ip': '1.1.1.1', 'cf-connecting-ip': '2.2.2.2', 'x-forwarded-for': '3.3.3.3' }
    expect(await ipOf({ peer: '198.51.100.7', headers: forged })).toBe('198.51.100.7')
  })

  it('without TRUST_PROXY: nonsense in X-Real-IP, or none, gives the socket address; cf-connecting-ip is ignored', async () => {
    expect(await ipOf({ peer: '172.18.0.5', headers: { 'x-real-ip': 'not an ip' } })).toBe('172.18.0.5')
    expect(await ipOf({ peer: '172.18.0.5' })).toBe('172.18.0.5')
    expect(await ipOf({ peer: '172.18.0.5', headers: { 'cf-connecting-ip': '2.2.2.2' } })).toBe('172.18.0.5')
    expect(await ipOf({})).toBe('unknown')
  })

  it('with TRUST_PROXY: cf-connecting-ip first, then x-forwarded-for, as before', async () => {
    expect(await ipOf({ trust: true, peer: '172.18.0.5', headers: { 'cf-connecting-ip': '2.2.2.2', 'x-real-ip': '1.1.1.1' } })).toBe(
      '2.2.2.2',
    )
    expect(await ipOf({ trust: true, peer: '172.18.0.5', headers: { 'x-forwarded-for': '3.3.3.3, 10.0.0.1' } })).toBe('3.3.3.3')
    expect(await ipOf({ trust: true, peer: '172.18.0.5' })).toBe('172.18.0.5')
  })
})

describe('access log mask', () => {
  it('hides the token of invitation and reset links, leaves other paths alone', () => {
    expect(loggedPath('/invite/abc123')).toBe('/invite/:token')
    expect(loggedPath('/reset/abc123')).toBe('/reset/:token')
    expect(loggedPath('/api/auth/link/abc123')).toBe('/api/auth/link/:token')
    expect(loggedPath('/api/auth/login')).toBe('/api/auth/login')
    expect(loggedPath('/invite')).toBe('/invite')
    expect(loggedPath('/api/app/me')).toBe('/api/app/me')
  })
})
