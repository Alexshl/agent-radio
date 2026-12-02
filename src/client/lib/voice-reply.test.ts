import { describe, expect, it } from 'vitest'
import { fmtTimer, pickMime, replyExt } from './voice-reply'

describe('pickMime', () => {
  it('prefers webm/opus, falls back to mp4 on Safari, null when nothing is supported', () => {
    expect(pickMime(() => true)).toBe('audio/webm;codecs=opus')
    expect(pickMime((t) => t === 'audio/mp4')).toBe('audio/mp4')
    expect(pickMime((t) => t === 'audio/webm')).toBe('audio/webm')
    expect(pickMime(() => false)).toBeNull()
  })
})

describe('replyExt', () => {
  it('maps a mime type to a file extension', () => {
    expect(replyExt('audio/webm;codecs=opus')).toBe('.webm')
    expect(replyExt('audio/mp4')).toBe('.mp4')
    expect(replyExt('')).toBe('.webm')
  })
})

describe('fmtTimer', () => {
  it('formats seconds as m:ss', () => {
    expect(fmtTimer(0)).toBe('0:00')
    expect(fmtTimer(7.9)).toBe('0:07')
    expect(fmtTimer(65)).toBe('1:05')
    expect(fmtTimer(120)).toBe('2:00')
    expect(fmtTimer(-3)).toBe('0:00')
  })
})
