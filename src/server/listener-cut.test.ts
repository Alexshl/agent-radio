// A rotated listen link and a disabled user cut the current stream listeners; a disabled user's station is closed.
import { describe, expect, it, vi } from 'vitest'
import { addUser, login, setup, userWithKey } from './test-utils'

const streamAuth = (t: ReturnType<typeof setup>, id: string, token: string) =>
  t.req('/internal/stream-auth', { headers: { 'X-Forwarded-Uri': `/stream/${id}.mp3?k=${token}` } })
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('listeners are cut', () => {
  it('rotating the listen link kills the listeners of the station and the old token stops working', async () => {
    const t = setup()
    const { station } = await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    expect((await streamAuth(t, station.id, station.listenToken)).status).toBe(200)
    const res = await t.req('/api/app/station/regenerate', { method: 'POST', cookie })
    expect(res.status).toBe(200)
    expect(t.icecast.killListeners).toHaveBeenCalledWith(station.id)
    expect((await streamAuth(t, station.id, station.listenToken)).status).toBe(404)
  })

  it('a failing icecast does not fail the request', async () => {
    const t = setup()
    await addUser(t, 'a@x.io')
    const cookie = await login(t, 'a@x.io')
    vi.mocked(t.icecast.killListeners as (id: string) => Promise<number>).mockRejectedValueOnce(new Error('icecast down'))
    expect((await t.req('/api/app/station/regenerate', { method: 'POST', cookie })).status).toBe(200)
    await tick()
  })

  it('disabling a user kills their listeners and closes their station', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    const { user, station } = await addUser(t, 'u@x.io')
    const admin = await login(t, 'admin@x.io')
    expect((await streamAuth(t, station.id, station.listenToken)).status).toBe(200)
    const res = await t.req(`/api/admin/users/${user.id}`, { method: 'PATCH', cookie: admin, json: { disabled: true } })
    expect(res.status).toBe(200)
    expect(t.icecast.killListeners).toHaveBeenCalledWith(station.id)
    expect((await streamAuth(t, station.id, station.listenToken)).status).toBe(404)
    // the app's own stream route closes too
    expect((await t.req(`/stream/${station.id}.m3u?k=${station.listenToken}`)).status).toBe(404)
    // enabled again: the same link works again
    await t.req(`/api/admin/users/${user.id}`, { method: 'PATCH', cookie: admin, json: { disabled: false } })
    expect((await streamAuth(t, station.id, station.listenToken)).status).toBe(200)
  })

  it('enabling or changing only the role does not cut anyone', async () => {
    const t = setup()
    await addUser(t, 'admin@x.io', 'admin')
    const { user } = await userWithKey(t, 'u@x.io')
    const admin = await login(t, 'admin@x.io')
    await t.req(`/api/admin/users/${user.id}`, { method: 'PATCH', cookie: admin, json: { role: 'admin' } })
    expect(t.icecast.killListeners).not.toHaveBeenCalled()
  })
})
