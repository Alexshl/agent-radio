import { describe, expect, it } from 'vitest'
import { IcecastStats } from './icecast'

const UA = 'Mozilla/5.0 (iPhone) Safari/604.1 pid=aaaaaaaaaaaaaaaa'
const listener = (id: number, age: number) =>
  `<listener><IP>1.1.1.1</IP><UserAgent>${UA}</UserAgent><Connected>${age}</Connected><ID>${id}</ID></listener>`

function make(ages: number[]) {
  const calls: string[] = []
  const fetchImpl = (async (url: string) => {
    calls.push(url)
    if (url.includes('status-json')) {
      return new Response(JSON.stringify({ icestats: { source: { listenurl: 'http://h/x', listeners: ages.length } } }))
    }
    if (url.includes('mount=/x-lo')) return new Response('no', { status: 400 })
    if (url.includes('listclients'))
      return new Response(`<icestats><source mount="/x">${ages.map((a, i) => listener(i + 1, a)).join('')}</source></icestats>`)
    return new Response('<iceresponse><return>1</return></iceresponse>')
  }) as unknown as typeof fetch
  return { calls, ice: new IcecastStats('http://ice', fetchImpl, { user: 'admin', password: 'p' }) }
}

describe('IcecastStats players', () => {
  it('listeners de-duplicates the connections of one player', async () => {
    expect(await make([226, 225, 50, 49, 4, 3]).ice.listeners('x')).toBe(1)
  })
  it('reapGhosts kills the old connections through killclient', async () => {
    const { ice, calls } = make([236, 235, 60, 59, 14, 13])
    expect(await ice.reapGhosts('x')).toBe(4)
    expect(calls.filter((u) => u.includes('killclient'))).toEqual([1, 2, 3, 4].map((i) => `http://ice/admin/killclient?mount=/x&id=${i}`))
  })
})

describe('IcecastStats light mount', () => {
  const ua = (pid: string) => `Mozilla/5.0 pid=${pid}`
  const cl = (id: number, pid: string, age: number) =>
    `<listener><UserAgent>${ua(pid)}</UserAgent><Connected>${age}</Connected><ID>${id}</ID></listener>`
  // main mount: players a, b; light mount: players b, c
  function make(sources: object[]) {
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(url)
      if (url.includes('status-json')) return new Response(JSON.stringify({ icestats: { source: sources } }))
      if (url.includes('mount=/x-lo')) return new Response(`<icestats>${cl(11, 'bbbbbbbbbb', 3)}${cl(12, 'cccccccccc', 3)}</icestats>`)
      if (url.includes('listclients')) return new Response(`<icestats>${cl(1, 'aaaaaaaaaa', 3)}${cl(2, 'bbbbbbbbbb', 3)}</icestats>`)
      return new Response('<iceresponse><return>1</return></iceresponse>')
    }) as unknown as typeof fetch
    return { calls, ice: new IcecastStats('http://ice', fetchImpl, { user: 'admin', password: 'p' }) }
  }
  const both = [
    { listenurl: 'http://h/x', listeners: 2 },
    { listenurl: 'http://h/x-lo', listeners: 2 },
  ]

  it('listeners sums both mounts of a station; a player on both counts once', async () => {
    expect(await make(both).ice.listeners('x')).toBe(3)
  })
  it('only the light mount live: its listeners count', async () => {
    expect(await make([{ listenurl: 'http://h/x-lo', listeners: 2 }]).ice.listeners('x')).toBe(2)
  })
  it('another station whose id ends like this one is not mixed in', async () => {
    expect(
      await make([
        { listenurl: 'http://h/ax-lo', listeners: 5 },
        { listenurl: 'http://h/ax', listeners: 5 },
      ]).ice.listeners('x'),
    ).toBe(0)
  })
  it('isUp follows the main mount', async () => {
    expect(await make([{ listenurl: 'http://h/x-lo', listeners: 0 }]).ice.isUp('x')).toBe(false)
    expect(await make(both).ice.isUp('x')).toBe(true)
  })
  it('killListeners cuts every connection of both mounts, and a failing icecast is not an error', async () => {
    const { ice, calls } = make(both)
    expect(await ice.killListeners('x')).toBe(4)
    expect(calls.filter((u) => u.includes('killclient'))).toEqual([
      'http://ice/admin/killclient?mount=/x&id=1',
      'http://ice/admin/killclient?mount=/x&id=2',
      'http://ice/admin/killclient?mount=/x-lo&id=11',
      'http://ice/admin/killclient?mount=/x-lo&id=12',
    ])
    const down = new IcecastStats('http://ice', (async () => Promise.reject(new Error('down'))) as unknown as typeof fetch, {
      user: 'a',
      password: 'p',
    })
    expect(await down.killListeners('x')).toBe(0)
    // without admin credentials nothing can be listed
    expect(await new IcecastStats('http://ice', (async () => new Response('x')) as unknown as typeof fetch).killListeners('x')).toBe(0)
  })
  it('reapGhosts kills on the mount the old connection belongs to', async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes('mount=/x-lo')) return new Response(`<icestats>${cl(11, 'bbbbbbbbbb', 10)}</icestats>`)
      if (url.includes('listclients')) return new Response(`<icestats>${cl(2, 'bbbbbbbbbb', 100)}</icestats>`)
      return new Response('ok')
    }) as unknown as typeof fetch
    const calls: string[] = []
    const ice = new IcecastStats(
      'http://ice',
      ((u: string) => {
        calls.push(u)
        return fetchImpl(u)
      }) as unknown as typeof fetch,
      { user: 'a', password: 'p' },
    )
    expect(await ice.reapGhosts('x')).toBe(1)
    expect(calls.filter((u) => u.includes('killclient'))).toEqual(['http://ice/admin/killclient?mount=/x&id=2'])
  })
})
