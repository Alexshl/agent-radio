// "Recent messages" list logic (components/ui.tsx useRecent).

export const RECENT_SHOWN = 3

// The first `limit` items, or all when open. The item whose voice reply is in progress (`keepId`) stays in the list, in its place, even when
// new messages pushed it past the limit: the list item is the owner of the reply, and removing it would drop the recording or the draft.
export function pickRecent<T extends { id: string }>(items: T[], open: boolean, keepId: string | null = null, limit = RECENT_SHOWN): T[] {
  if (open) return items
  return items.filter((m, i) => i < limit || m.id === keepId)
}
