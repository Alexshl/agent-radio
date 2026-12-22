// Decisions of the playlist editor (pages/Library.tsx).

// A new playlist was created on the server (POST) but the next step failed: the draft takes the id, so the retry saves (PUT) the same
// playlist instead of creating a second one. A draft that already has an id (or was replaced meanwhile) is left alone.
export function adoptCreatedId<T extends { id: string | null }>(draft: T, created: string, sentId: string | null): T {
  return sentId === null && draft.id === null ? { ...draft, id: created } : draft
}

// opening another playlist / starting a new one would drop the unsaved changes of the draft
export const needsDiscardConfirm = (draft: { dirty: boolean }) => draft.dirty
