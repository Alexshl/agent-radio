import { describe, expect, it } from 'vitest'
import { messageBadge } from './message-badge'

describe('messageBadge', () => {
  it('a queued message is shown as queued, not as "nobody listened"', () => {
    expect(messageBadge({ status: 'queued', type: 'text' }).key).toBe('queued')
  })
  it('the other statuses keep their badges', () => {
    expect(messageBadge({ status: 'waiting', type: 'text' }).key).toBe('waiting')
    for (const status of ['aired', 'onair', 'playing'])
      expect(messageBadge({ status, type: 'text' })).toEqual({ key: 'aired', tone: 't-success' })
    expect(messageBadge({ status: 'failed', type: 'text' }).tone).toBe('t-danger')
    expect(messageBadge({ status: 'skipped', type: 'text' }).key).toBe('skipped')
    expect(messageBadge({ status: 'skipped', type: 'audio' }).key).toBe('audioSkipped')
  })
})
