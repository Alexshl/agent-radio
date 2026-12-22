// Who may put what on a station, then apply it live.
import { eq } from 'drizzle-orm'
import type { FullDeps } from './deps'
import { presets } from './db/schema'
import { HttpError } from './lib/http'
import { assertPublicUrl } from './lib/safe-fetch'
import { getSetting } from './lib/settings'
import { closeOpenPlays } from './learn/plays'
import { type StationRow, type StationSource, parseSource, setStationSource, withStationLock } from './stations'
import type { UserRow } from './lib/auth'

// Who may put which relay URL on a station: presets for everybody, other URLs unless the admin switched them off. Admins get no bypass for
// the address check itself: the URL must resolve only to public addresses (the engine then pulls it through the app's relay).
export function assertOwnUrlAllowed(deps: Pick<FullDeps, 'db'>, user: Pick<UserRow, 'role'>, url: string) {
  const isPreset = !!deps.db.select().from(presets).where(eq(presets.url, url)).get()
  if (!isPreset && user.role !== 'admin' && !getSetting(deps.db, 'allowOwnUrls')) {
    throw new HttpError(403, 'own_urls_disabled', 'Own stream links are switched off by the administrator')
  }
}

export async function checkSourceAllowed(deps: FullDeps, user: Pick<UserRow, 'role'>, source: StationSource) {
  if (source.type !== 'relay') return
  assertOwnUrlAllowed(deps, user, source.url)
  await assertPublicUrl(source.url, deps.resolver)
}

export async function changeSource(deps: FullDeps, user: UserRow, st: StationRow, source: StationSource) {
  await checkSourceAllowed(deps, user, source)
  try {
    const before = parseSource(st.source)
    const next = await setStationSource(deps.db, deps.config, deps.engine, st, source)
    // learn mode: another playlist (the type stays userplaylist, so the scheduler sees no change) must not play out the songs queued from
    // the old one. The same playlist saved again keeps its queue.
    if (user.learnMode && before.type === 'userplaylist' && source.type === 'userplaylist' && before.playlistId !== source.playlistId) {
      await withStationLock(st.id, () => deps.engine.flushMusic(st.id)).catch(() => {})
      closeOpenPlays(deps.db, st.id)
    }
    return next
  } catch (e) {
    if (e instanceof HttpError) throw e
    console.error('set source failed:', e instanceof Error ? e.message : e)
    throw new HttpError(503, 'engine_unavailable', 'Engine did not accept the source')
  }
}
