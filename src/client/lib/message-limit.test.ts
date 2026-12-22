import { describe, expect, it } from 'vitest'
import { limitOptions } from './message-limit'

describe('limitOptions', () => {
  it('the usual choices for 0 / 20 / 60', () => {
    for (const n of [0, 20, 60]) expect(limitOptions(n)).toEqual([60, 20, 0])
  })
  it('adds the real number when it is another one, "no limit" stays last', () => {
    expect(limitOptions(35)).toEqual([60, 35, 20, 0])
    expect(limitOptions(120)).toEqual([120, 60, 20, 0])
  })
})
