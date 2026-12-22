export interface ScanKept {
  kept?: number
  keptReason?: 'walk_failed' | 'empty' | 'many_missing' | null
}

// A scan that kept tracks it could not find (the library scan never deletes after a failed or empty walk, nor after a mass disappearance
// unless an admin forces it). Only a mass disappearance can be forced: a failed or empty walk is a broken mount, not a deletion.
export function scanNotice(
  last: ScanKept | null,
): { reason: 'walk_failed' | 'empty' | 'many_missing'; kept: number; canForce: boolean } | null {
  if (!last?.keptReason || !last.kept || last.kept <= 0) return null
  return { reason: last.keptReason, kept: last.kept, canForce: last.keptReason === 'many_missing' }
}
