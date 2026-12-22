import { describe, expect, it } from 'vitest'
import { adoptCreatedId, needsDiscardConfirm } from './playlist-draft'

describe('playlist draft', () => {
  it('a created playlist id goes into the unsaved draft, so a retry updates it', () => {
    const d = { id: null, name: 'x', dirty: true }
    expect(adoptCreatedId(d, 'p1', null)).toEqual({ id: 'p1', name: 'x', dirty: true })
  })
  it('an existing id or another draft is not overwritten', () => {
    const d = { id: 'p0', name: 'x', dirty: true }
    expect(adoptCreatedId(d, 'p1', 'p0')).toBe(d)
    expect(adoptCreatedId(d, 'p1', null)).toBe(d)
  })
  it('only unsaved changes need a confirmation', () => {
    expect(needsDiscardConfirm({ dirty: true })).toBe(true)
    expect(needsDiscardConfirm({ dirty: false })).toBe(false)
  })
})
