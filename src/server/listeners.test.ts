import { describe, expect, it, vi } from 'vitest'
import { ListenerTracker } from './listeners'
import { addUser, setup } from './test-utils'

describe('ListenerTracker.observeAll', () => {
  it('a pass that is still running is not started twice', async () => {
    const t0 = setup()
    await addUser(t0, 'a@x.io')
    let release: (n: number) => void = () => {}
    const listeners = vi.fn(() => new Promise<number>((r) => (release = r)))
    const t = new ListenerTracker(t0.db, { listeners, reapGhosts: async () => 0 })
    const first = t.observeAll()
    await vi.waitFor(() => expect(listeners).toHaveBeenCalledTimes(1))
    await t.observeAll()
    expect(listeners).toHaveBeenCalledTimes(1)
    release(1)
    await first
    const again = t.observeAll()
    await vi.waitFor(() => expect(listeners).toHaveBeenCalledTimes(2))
    release(0)
    await again
  })
})
