// Signed, expiring URLs of one library track (the two-channel queue): HMAC-SHA256 with the app secret over purpose + track id + expiry.
// The signature travels in the query string (?e=<expiry>&s=<signature>), which neither the app's nor the front proxy's access log keeps.
import { createHmac } from 'node:crypto'
import type { Config } from '../config'
import { safeEqual } from './api-keys'
import { getAppSecret } from './secrets'

export const TRACK_URL_TTL_MS = 24 * 3600_000
const PURPOSE = 'track-audio'

const sign = (secret: string, id: string, exp: number) =>
  createHmac('sha256', secret).update(`${PURPOSE}\n${id}\n${exp}`).digest('base64url')

// The secret is read once; the returned function signs the URL of a track.
export function trackUrlSigner(config: Config, now = Date.now()): (id: string) => string {
  const secret = getAppSecret(config)
  const exp = now + TRACK_URL_TTL_MS
  return (id) => `${config.publicUrl}/api/track/${encodeURIComponent(id)}?e=${exp}&s=${sign(secret, id, exp)}`
}

// bad: the signature does not match (or is malformed); expired: valid but past its time
export function verifyTrackUrl(
  config: Config,
  id: string,
  e: string | undefined,
  s: string | undefined,
  now = Date.now(),
): 'ok' | 'bad' | 'expired' {
  const exp = Number(e)
  if (!e || !s || !/^\d{1,16}$/.test(e) || !Number.isSafeInteger(exp)) return 'bad'
  if (!safeEqual(sign(getAppSecret(config), id, exp), s)) return 'bad'
  return now > exp ? 'expired' : 'ok'
}
