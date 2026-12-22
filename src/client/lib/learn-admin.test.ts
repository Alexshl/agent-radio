import { describe, expect, it } from 'vitest'
import { bulkPercent, mergeSongs, noteLangs, placeholderChip, syncPromptText } from './learn-admin'

describe('learn admin helpers', () => {
  it('bulkPercent counts done and failed, caps at 100', () => {
    expect(bulkPercent({ total: 0, done: 0, failed: 0 })).toBe(0)
    expect(bulkPercent({ total: 10, done: 3, failed: 1 })).toBe(40)
    expect(bulkPercent({ total: 2, done: 3, failed: 1 })).toBe(100)
  })
  it('placeholderChip shows sections as opening tags', () => {
    expect(placeholderChip('targetCode')).toBe('{{targetCode}}')
    expect(placeholderChip('#lyrics ... /lyrics')).toBe('{{#lyrics}}')
    expect(placeholderChip('^lyrics ... /lyrics')).toBe('{{^lyrics}}')
  })
  it('mergeSongs drops duplicates, noteLangs joins', () => {
    expect(
      mergeSongs([
        [{ trackId: 'a' }, { trackId: 'b' }],
        [{ trackId: 'b' }, { trackId: 'c' }],
      ]).map((s) => s.trackId),
    ).toEqual(['a', 'b', 'c'])
    expect(noteLangs([{ lang: 'ru' }, { lang: 'uk' }])).toBe('ru, uk')
  })
})

describe('syncPromptText', () => {
  it('takes the first and the changed server prompt while the text is unedited', () => {
    expect(syncPromptText('', null, 'a')).toBe('a')
    expect(syncPromptText('a', 'a', 'b')).toBe('b')
  })
  it('keeps unsaved edits when the server prompt is unchanged or changes', () => {
    expect(syncPromptText('mine', 'a', 'a')).toBe('mine')
    expect(syncPromptText('mine', 'a', 'b')).toBe('mine')
  })
})
