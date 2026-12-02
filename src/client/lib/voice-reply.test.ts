import { describe, expect, it, vi } from 'vitest'
import { createRecordingPause, fmtTimer, type PausablePlayer, pickMime, replyExt } from './voice-reply'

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

describe('createRecordingPause', () => {
  const mk = (over: Partial<PausablePlayer> = {}) => {
    const p: PausablePlayer = { current: {}, playing: true, loading: false, pause: vi.fn(), resume: vi.fn(), ...over }
    return { p, c: createRecordingPause(() => p) }
  }
  it('pauses a playing radio once and resumes it once', () => {
    const { p, c } = mk()
    c.pause()
    c.pause()
    expect(p.pause).toHaveBeenCalledTimes(1)
    c.resume()
    c.resume()
    expect(p.resume).toHaveBeenCalledTimes(1)
  })
  it('does nothing when nothing played or no source is loaded', () => {
    for (const over of [{ playing: false }, { current: null }]) {
      const { p, c } = mk(over)
      c.pause()
      c.resume()
      expect(p.pause).not.toHaveBeenCalled()
      expect(p.resume).not.toHaveBeenCalled()
    }
  })
})
