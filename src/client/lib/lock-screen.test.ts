import { describe, expect, it } from 'vitest'
import { lockScreenText } from './lock-screen'

const liveSrc = { kind: 'live', title: 'My air · Rock', subtitle: undefined }
const name = (s: string) => `My air · ${s}`

describe('lockScreenText', () => {
  it('a live stream with a known song shows the song, the station below', () => {
    expect(lockScreenText(liveSrc, { song: 'Song', sourceName: 'Rock' }, name)).toEqual({ title: 'Song', artist: 'My air · Rock' })
  })
  it('a live stream without a song yet shows the station', () => {
    expect(lockScreenText(liveSrc, { song: '', sourceName: 'Rock' }, name)).toEqual({ title: 'My air · Rock', artist: '' })
  })
  it('a file ignores the live info', () => {
    const t = { kind: 'track', title: 'T', subtitle: 'A' }
    expect(lockScreenText(t, { song: 'Song', sourceName: 'Rock' }, name)).toEqual({ title: 'T', artist: 'A' })
  })
})
