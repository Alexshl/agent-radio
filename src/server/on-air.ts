// What every "is the station on air" answer is built from: is the stream up, who listens, what plays now (a file of ours wins over the stream title).
// The caller passes the listener count it needs: `observe` (records the sighting, agent / shortcut routes) or a plain read (the polled page).
import type { FullDeps } from './deps'

export async function onAirNow<L>(deps: Pick<FullDeps, 'icecast' | 'airing'>, stationId: string, listeners: Promise<L>) {
  const [up, ls, streamTitle] = await Promise.all([deps.icecast.isUp(stationId), listeners, deps.icecast.title?.(stationId) ?? null])
  const file = deps.airing.current(stationId)
  return { up: up === true, listeners: ls, title: file ? file.title : streamTitle, file: !!file }
}
