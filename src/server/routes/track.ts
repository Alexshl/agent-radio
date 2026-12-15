// Public, signed download of ONE library track for the two-channel queue (GET /api/app/queue hands out the URLs). No session: the signature
// (HMAC over the track id + expiry, see lib/signed-url.ts) is the proof. Range is supported (seeking, resuming).
import { Hono } from 'hono'
import type { FullDeps } from '../deps'
import { HttpError, notFound } from '../lib/http'
import { serveFile } from '../lib/serve-file'
import { verifyTrackUrl } from '../lib/signed-url'

export function trackRoutes(deps: FullDeps) {
  const r = new Hono()
  r.get('/:id', (c) => {
    const id = c.req.param('id')
    const v = verifyTrackUrl(deps.config, id, c.req.query('e'), c.req.query('s'))
    if (v === 'bad') throw new HttpError(403, 'bad_signature', 'Bad signature')
    if (v === 'expired') throw new HttpError(410, 'expired', 'The link has expired')
    let file: string
    try {
      file = deps.library.fileOf(id).file
    } catch {
      throw notFound('Track not found')
    }
    return serveFile(c, file)
  })
  return r
}
