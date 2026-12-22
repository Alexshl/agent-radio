import { describe, expect, it } from 'vitest'
import { pickRecent } from './recent'

const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id }))
const ids = (l: { id: string }[]) => l.map((m) => m.id)

describe('pickRecent', () => {
  it('shows the first three, or all when open', () => {
    expect(ids(pickRecent(items, false))).toEqual(['a', 'b', 'c'])
    expect(ids(pickRecent(items, true))).toHaveLength(6)
  })
  it('keeps the message with an active reply in its place after new messages pushed it down', () => {
    expect(ids(pickRecent(items, false, 'e'))).toEqual(['a', 'b', 'c', 'e'])
  })
  it('an id that is not in the list (the routed reply) or null changes nothing', () => {
    expect(ids(pickRecent(items, false, 'route'))).toEqual(['a', 'b', 'c'])
    expect(ids(pickRecent(items, false, null))).toEqual(['a', 'b', 'c'])
  })
})
