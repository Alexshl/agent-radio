// Stream quality of one device (not of the station): the main MP3 mount or the light AAC one (`/stream/<id>-lo.aac`, see docs/stream-quality.md).
// `auto` starts on the main stream, goes light after repeated trouble and comes back after a quiet period. Pure functions: the controller owns the state.

export type QualitySetting = 'auto' | 'high' | 'low'

export const QUALITY_KEY = 'ar-stream-quality'

// auto: this many drops (a stream that broke or stalled and is being re-opened) within the window switch to the light stream
export const AUTO_TROUBLE_COUNT = 2
export const AUTO_TROUBLE_WINDOW_MS = 60_000
// auto: this long on the light stream without a single drop and the main one is tried again (a normal re-open)
export const AUTO_RECOVER_MS = 5 * 60_000

export function parseQuality(raw: string | null | undefined): QualitySetting {
  return raw === 'high' || raw === 'low' ? raw : 'auto'
}

// Records a drop at `now`: the history keeps the ones inside the window; `switchLow` when there are AUTO_TROUBLE_COUNT of them.
export function recordTrouble(history: readonly number[], now: number): { history: number[]; switchLow: boolean } {
  const kept = [...history.filter((t) => now - t < AUTO_TROUBLE_WINDOW_MS), now]
  return { history: kept, switchLow: kept.length >= AUTO_TROUBLE_COUNT }
}

// the light stream was quiet long enough (no drop for AUTO_RECOVER_MS since `lastTroubleAt`)
export function recoverDue(lastTroubleAt: number, now: number): boolean {
  return now - lastTroubleAt >= AUTO_RECOVER_MS
}
