// Two-channel mode (the iOS app): the station's queue, the voice long poll, device presence and message state. Mounted into /api/app, so
// it sits behind the same session + CSRF checks. Contract: docs/voice-channel.md.
import { Hono } from 'hono'
import { z } from 'zod'
import type { FullDeps } from '../deps'
import { DEVICE_ID } from '../devices'
import type { AppEnv } from '../env'
import { HttpError, badRequest } from '../lib/http'
import { stationOfUser } from '../stations'
import { pendingVoice, queueView, reportDeviceState } from '../voice'

export const MAX_VOICE_WAIT_SEC = 25

const pollQuery = z.object({
  device: z.string().regex(DEVICE_ID),
  wait: z.coerce.number().min(0).max(MAX_VOICE_WAIT_SEC).optional(),
})
const deviceQuery = z.object({ device: z.string().regex(DEVICE_ID) })
const stateBody = z.object({ device: z.string().regex(DEVICE_ID), state: z.enum(['started', 'played', 'failed']) })

export function voiceRoutes(deps: FullDeps) {
  const { db, devices } = deps
  const r = new Hono<AppEnv>()

  r.get('/queue', (c) => {
    const st = stationOfUser(db, c.get('user').id)
    if (!st) throw new HttpError(404, 'no_station', 'No station for this user')
    return c.json(queueView(deps, st, c.req.query('ignoreSwitch') === '1'), 200, { 'Cache-Control': 'no-store' })
  })

  r.get('/voice/next', async (c) => {
    const q = pollQuery.safeParse({ device: c.req.query('device'), wait: c.req.query('wait') })
    if (!q.success) throw badRequest('invalid_query', `Expected ?device=<[A-Za-z0-9-]{1,64}>&wait=0..${MAX_VOICE_WAIT_SEC}`)
    const userId = c.get('user').id
    // held messages (waiting) become deliverable at once for a device that has just come
    void deps.delivery.tick().catch(() => {})
    const list = await devices.poll(userId, q.data.device, q.data.wait ?? 0, c.req.raw.signal, (d) => pendingVoice(deps, userId, d))
    return c.json({ messages: list }, 200, { 'Cache-Control': 'no-store' })
  })

  r.delete('/voice/device', (c) => {
    const q = deviceQuery.safeParse({ device: c.req.query('device') })
    if (!q.success) throw badRequest('invalid_query', 'Expected ?device=<[A-Za-z0-9-]{1,64}>')
    devices.remove(c.get('user').id, q.data.device)
    return c.json({ ok: true })
  })

  r.post('/voice/:id/state', async (c) => {
    const body = stateBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) throw badRequest('invalid_body', 'Expected {device, state: started|played|failed}')
    reportDeviceState(deps, c.get('user').id, c.req.param('id'), body.data.device, body.data.state)
    return c.json({ ok: true })
  })

  return r
}
