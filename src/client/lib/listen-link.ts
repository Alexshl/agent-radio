import type { PlayerSource } from './player-controller'

export interface ListenLinks {
  webStreamPath: string
  webStreamLoPath?: string
}

// A new listen link cuts the old one at once (the server drops the listeners and refuses the old token). What the player of this page does:
// a live stream that plays (or is starting / reconnecting) restarts on the new URL, a paused one is closed (it would reopen the old URL).
export function relinkAction(
  cur: PlayerSource | null,
  active: boolean,
  links: ListenLinks,
): { type: 'none' } | { type: 'restart'; source: PlayerSource } | { type: 'stop' } {
  if (!cur || cur.kind !== 'live') return { type: 'none' }
  if (!active) return { type: 'stop' }
  return { type: 'restart', source: { ...cur, src: links.webStreamPath, srcLo: links.webStreamLoPath } }
}
