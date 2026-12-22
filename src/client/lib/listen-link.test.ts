import { describe, expect, it } from 'vitest'
import { relinkAction } from './listen-link'
import type { PlayerSource } from './player-controller'

const live: PlayerSource = { key: 'live', kind: 'live', src: '/stream/a.mp3?k=old', srcLo: '/stream/a-lo.aac?k=old', title: 'Live' }
const links = { webStreamPath: '/stream/a.mp3?k=new', webStreamLoPath: '/stream/a-lo.aac?k=new' }

describe('relinkAction', () => {
  it('a playing live stream restarts on the new URLs', () => {
    expect(relinkAction(live, true, links)).toEqual({
      type: 'restart',
      source: { ...live, src: '/stream/a.mp3?k=new', srcLo: '/stream/a-lo.aac?k=new' },
    })
  })
  it('a paused live stream is closed, nothing loaded or a file is left alone', () => {
    expect(relinkAction(live, false, links)).toEqual({ type: 'stop' })
    expect(relinkAction(null, true, links)).toEqual({ type: 'none' })
    expect(relinkAction({ ...live, kind: 'track' }, true, links)).toEqual({ type: 'none' })
  })
})
