// The per-hour message limit select of the admin TTS tab: the usual choices, and the real value too when it is another number
// (set through the API or the environment), so the select never shows a limit that is not in force.
export const LIMIT_CHOICES = [60, 20, 0]

export function limitOptions(current: number): number[] {
  return LIMIT_CHOICES.includes(current) ? LIMIT_CHOICES : [...LIMIT_CHOICES, current].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : b - a))
}
