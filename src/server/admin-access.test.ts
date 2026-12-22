// Access checks and happy paths of the admin and sign-in routes that had no test of their own.
import { describe, expect, it } from 'vitest'
import { addUser, login, setup } from './test-utils'

// every admin route (method, path with sample parameters): none of them may answer without an admin session
const ADMIN_ROUTES: [string, string][] = [
  ['GET', '/users'],
  ['PATCH', '/users/x'],
  ['POST', '/users/x/reset'],
  ['POST', '/invites'],
  ['DELETE', '/invites/x'],
  ['GET', '/pronunciations'],
  ['POST', '/pronunciations'],
  ['PATCH', '/pronunciations/x'],
  ['DELETE', '/pronunciations/x'],
  ['GET', '/tts'],
  ['GET', '/llm'],
  ['PUT', '/llm'],
  ['PUT', '/llm/openai/key'],
  ['DELETE', '/llm/openai/key'],
  ['GET', '/llm/openai/models'],
  ['POST', '/llm/test'],
  ['GET', '/tts/local'],
  ['PUT', '/tts/local/x'],
  ['PUT', '/tts/providers/azure'],
  ['DELETE', '/tts/providers/azure'],
  ['POST', '/tts/providers/azure/test'],
  ['GET', '/tts/piper'],
  ['POST', '/tts/piper/refresh'],
  ['POST', '/tts/piper/x/download'],
  ['DELETE', '/tts/piper/x'],
  ['PUT', '/tts/voices/x'],
  ['PUT', '/tts/default'],
  ['GET', '/settings'],
  ['PUT', '/settings'],
  ['GET', '/library'],
  ['DELETE', '/library/tracks/x'],
  ['POST', '/library/rescan'],
  ['GET', '/presets'],
  ['POST', '/presets'],
  ['PUT', '/presets/x'],
  ['DELETE', '/presets/x'],
  ['POST', '/presets/check'],
  ['POST', '/presets/x/check'],
  ['GET', '/server'],
  ['POST', '/engine/restart'],
  ['GET', '/backup'],
]

describe('admin routes: access', () => {
  it('answer 401 without a session and 403 to a plain user, on every route', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    await addUser(t, 'u@x.io')
    const userCookie = await login(t, 'u@x.io')
    for (const [method, path] of ADMIN_ROUTES) {
      const url = `/api/admin${path}`
      const init = method === 'GET' ? {} : { method, json: {} }
      const anon = await t.req(url, { method, ...init })
      expect(anon.status, `${method} ${path} without a session`).toBe(401)
      const user = await t.req(url, { method, cookie: userCookie, ...init })
      expect(user.status, `${method} ${path} as a plain user`).toBe(403)
    }
  })
})

describe('admin TTS routes', () => {
  const adminCookie = async (t: ReturnType<typeof setup>) => {
    await addUser(t, 'admin@x.io', 'admin')
    return login(t, 'admin@x.io')
  }

  it('a voice can be switched off and on, and an unknown one is 404', async () => {
    const t = setup()
    const cookie = await adminCookie(t)
    const key = 'piper:uk_UA-mykyta-high'
    const state = async () => {
      const res = await t.req('/api/admin/tts', { cookie })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { voices: { key: string; enabled: boolean }[] }
      return body.voices.find((v) => v.key === key)?.enabled
    }
    expect(await state()).toBe(true)
    expect(
      (await t.req(`/api/admin/tts/voices/${encodeURIComponent(key)}`, { method: 'PUT', cookie, json: { enabled: false } })).status,
    ).toBe(200)
    expect(await state()).toBe(false)
    expect(
      (await t.req(`/api/admin/tts/voices/${encodeURIComponent(key)}`, { method: 'PUT', cookie, json: { enabled: true } })).status,
    ).toBe(200)
    expect(await state()).toBe(true)
    expect((await t.req('/api/admin/tts/voices/nope:none', { method: 'PUT', cookie, json: { enabled: false } })).status).toBe(404)
    expect(
      (await t.req(`/api/admin/tts/voices/${encodeURIComponent(key)}`, { method: 'PUT', cookie, json: { enabled: 'yes' } })).status,
    ).toBe(400)
  })

  it('the default voice of a language is set, a multilingual one becomes the general default, an unknown one is 404', async () => {
    const t = setup()
    const cookie = await adminCookie(t)
    const put = (voice: string | null) => t.req('/api/admin/tts/default', { method: 'PUT', cookie, json: { voice } })
    expect((await put('piper:uk_UA-mykyta-high')).status).toBe(200)
    expect((await put('no:such')).status).toBe(404)
    const tts = (await (await t.req('/api/admin/tts', { cookie })).json()) as { voices: { key: string; isDefault: boolean }[] }
    expect(tts.voices.find((v) => v.key === 'piper:uk_UA-mykyta-high')?.isDefault).toBe(true)
    expect((await t.req('/api/admin/tts/default', { method: 'PUT', cookie, json: { voice: 5 } })).status).toBe(400)
  })

  it('piper: an unknown voice is 404 for download and delete', async () => {
    const t = setup()
    const cookie = await adminCookie(t)
    expect((await t.req('/api/admin/tts/piper/nope/download', { method: 'POST', cookie })).status).toBe(404)
    expect((await t.req('/api/admin/tts/piper/nope', { method: 'DELETE', cookie })).status).toBe(404)
  })

  it('local engines: an unknown one is 404, an empty state is served', async () => {
    const t = setup()
    const cookie = await adminCookie(t)
    expect((await t.req('/api/admin/tts/local/nope', { method: 'PUT', cookie, json: { enabled: true } })).status).toBe(404)
    expect((await t.req('/api/admin/tts/local', { cookie })).status).toBe(200)
  })
})

describe('admin LLM routes', () => {
  it('settings are saved and read back, the key is write-only, an unknown provider is 404', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    const cookie = await login(t, 'admin@x.io')
    const put = await t.req('/api/admin/llm', { method: 'PUT', cookie, json: { provider: 'openai', model: 'gpt-x', dailyLimit: 7 } })
    expect(put.status).toBe(200)
    const state = (await (await t.req('/api/admin/llm', { cookie })).json()) as {
      provider: string
      model: string
      dailyLimit: number
      providers: { id: string; hasKey: boolean }[]
    }
    expect(state).toMatchObject({ provider: 'openai', model: 'gpt-x', dailyLimit: 7 })
    expect(state.providers.find((p) => p.id === 'openai')?.hasKey).toBe(false)
    expect((await t.req('/api/admin/llm/openai/key', { method: 'PUT', cookie, json: { key: 'sk-test' } })).status).toBe(200)
    const after = await t.req('/api/admin/llm', { cookie })
    expect(JSON.stringify(await after.json())).not.toContain('sk-test')
    expect(
      ((await (await t.req('/api/admin/llm', { cookie })).json()) as typeof state).providers.find((p) => p.id === 'openai')?.hasKey,
    ).toBe(true)
    expect((await t.req('/api/admin/llm/openai/key', { method: 'DELETE', cookie })).status).toBe(200)
    expect(
      ((await (await t.req('/api/admin/llm', { cookie })).json()) as typeof state).providers.find((p) => p.id === 'openai')?.hasKey,
    ).toBe(false)
    expect((await t.req('/api/admin/llm/nope/key', { method: 'PUT', cookie, json: { key: 'k' } })).status).toBe(404)
    expect((await t.req('/api/admin/llm', { method: 'PUT', cookie, json: { provider: 'nope' } })).status).toBe(400)
  })
})

describe('sign-in routes: access', () => {
  it('the routes of a signed-in user answer 401 without a session', async () => {
    const t = setup()
    const routes: [string, string][] = [
      ['GET', '/me'],
      ['POST', '/password'],
      ['GET', '/passkeys'],
      ['POST', '/passkeys/options'],
      ['POST', '/passkeys'],
      ['DELETE', '/passkeys/x'],
      ['POST', '/app-handoff'],
    ]
    for (const [method, path] of routes) {
      const json = method === 'GET' ? undefined : path === '/app-handoff' ? { cc: 'c'.repeat(43) } : {}
      const res = await t.req(`/api/auth${path}`, { method, json })
      expect(res.status, `${method} ${path}`).toBe(401)
    }
  })

  it('a signed-in user lists no passkeys at first and gets an app handoff link', async () => {
    const t = setup()
    await addUser(t, 'u@x.io')
    const cookie = await login(t, 'u@x.io')
    const list = await t.req('/api/auth/passkeys', { cookie })
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ passkeys: [] })
    expect((await t.req('/api/auth/passkeys/nope', { method: 'DELETE', cookie })).status).toBe(404)
    const handoff = await t.req('/api/auth/app-handoff', { method: 'POST', cookie, json: { cc: 'c'.repeat(43) } })
    expect(handoff.status).toBe(200)
    expect(((await handoff.json()) as { url: string }).url).toMatch(/^agentradio:\/\/auth\?code=/)
  })

  it('logout ends the session', async () => {
    const t = setup()
    await addUser(t, 'u@x.io')
    const cookie = await login(t, 'u@x.io')
    expect((await t.req('/api/auth/me', { cookie })).status).toBe(200)
    expect((await t.req('/api/auth/logout', { method: 'POST', cookie })).status).toBe(200)
    expect((await t.req('/api/auth/me', { cookie })).status).toBe(401)
  })
})
