import { describe, expect, it } from 'vitest'
import { scanNotice } from './scan-notice'

describe('scanNotice', () => {
  it('nothing kept, no notice', () => {
    expect(scanNotice(null)).toBeNull()
    expect(scanNotice({ kept: 0, keptReason: null })).toBeNull()
    expect(scanNotice({})).toBeNull()
  })
  it('only many_missing can be forced', () => {
    expect(scanNotice({ kept: 40, keptReason: 'many_missing' })).toEqual({ reason: 'many_missing', kept: 40, canForce: true })
    expect(scanNotice({ kept: 3, keptReason: 'walk_failed' })?.canForce).toBe(false)
    expect(scanNotice({ kept: 3, keptReason: 'empty' })?.canForce).toBe(false)
  })
})
