// The text of the lock screen / Control Center (Media Session metadata). A live stream shows the song of the moment (when known) with the
// station on the second line; everything else shows the loaded source.
export function lockScreenText(
  cur: { kind: string; title: string; subtitle?: string },
  live: { song: string; sourceName: string },
  liveTitle: (sourceName: string) => string,
): { title: string; artist: string } {
  if (cur.kind === 'live' && live.song) return { title: live.song, artist: liveTitle(live.sourceName) }
  return { title: cur.title, artist: cur.subtitle ?? '' }
}
