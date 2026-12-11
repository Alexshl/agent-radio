import { describe, expect, it } from 'vitest'
import { AUTO_RECOVER_MS, AUTO_TROUBLE_WINDOW_MS, parseQuality, recordTrouble, recoverDue } from './stream-quality'

describe('stream quality (pure)', () => {
  it('parseQuality falls back to auto', () => {
    expect(parseQuality('high')).toBe('high')
    expect(parseQuality('low')).toBe('low')
    expect(parseQuality('auto')).toBe('auto')
    expect(parseQuality('x')).toBe('auto')
    expect(parseQuality(null)).toBe('auto')
  })
  it('two drops inside the window switch, one does not', () => {
    const a = recordTrouble([], 1000)
    expect(a.switchLow).toBe(false)
    expect(recordTrouble(a.history, 1000 + AUTO_TROUBLE_WINDOW_MS - 1).switchLow).toBe(true)
    expect(recordTrouble(a.history, 1000 + AUTO_TROUBLE_WINDOW_MS).switchLow).toBe(false)
  })
  it('old drops leave the history', () => {
    expect(recordTrouble([0, 10], 200_000).history).toEqual([200_000])
  })
  it('recoverDue after the quiet period', () => {
    expect(recoverDue(0, AUTO_RECOVER_MS - 1)).toBe(false)
    expect(recoverDue(0, AUTO_RECOVER_MS)).toBe(true)
  })
})
