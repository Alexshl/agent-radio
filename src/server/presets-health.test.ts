import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { presets } from './db/schema'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import type { Transport } from './lib/safe-fetch'
import { checkAllPresets, checkPreset, ffmpegProbe, parseMaxVolume, probeUrl } from './presets-health'
import { addUser, fakeResolver, login, setup } from './test-utils'

const VOL = (max: string) => `[Parsed_volumedetect_0 @ 0x1] mean_volume: -30.1 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: ${max} dB\n`

type T = ReturnType<typeof setup>

function addPreset(t: T, id: string, failCount = 0) {
  t.db
    .insert(presets)
    .values({
      id,
      name: `Station ${id}`,
      url: `https://${id}.example/stream`,
      position: 0,
      failCount,
      status: failCount ? 'fail' : 'unknown',
    })
    .run()
}
const row = (t: T, id: string) => t.db.select().from(presets).where(eq(presets.id, id)).get()

describe('parseMaxVolume / probeUrl', () => {
  it('reads max_volume from the volumedetect output', () => {
    expect(parseMaxVolume(VOL('-3.5'))).toBe(-3.5)
    expect(parseMaxVolume(VOL('-inf'))).toBe(Number.NEGATIVE_INFINITY)
    expect(parseMaxVolume('Server returned 5XX Server Error reply')).toBeNull()
  })

  it('ok for audible audio, fail for silence, no volume line and a failing run', async () => {
    expect(await probeUrl('u', async () => VOL('-12.0'))).toBe(true)
    expect(await probeUrl('u', async () => VOL('-60.0'))).toBe(false)
    expect(await probeUrl('u', async () => VOL('-inf'))).toBe(false)
    expect(await probeUrl('u', async () => 'no stats')).toBe(false)
    expect(
      await probeUrl('u', async () => {
        throw new Error('ffmpeg exited with 1')
      }),
    ).toBe(false)
  })
})

describe('fail_count', () => {
  it('counts failures in a row and resets on success', async () => {
    const t = setup()
    addPreset(t, 'a')
    const bad = async () => 'nothing'
    expect((await checkPreset(t.db, 'a', bad))?.failCount).toBe(1)
    const second = await checkPreset(t.db, 'a', bad)
    expect(second).toMatchObject({ failCount: 2, status: 'fail' })
    expect(second?.checkedAt).toBeTypeOf('number')
    expect(await checkPreset(t.db, 'a', async () => VOL('-9'))).toMatchObject({ failCount: 0, status: 'ok' })
    expect(await checkPreset(t.db, 'nope', bad)).toBeNull()
  })

  it('checks every preset one after another and never deletes', async () => {
    const t = setup()
    for (const id of ['a', 'b', 'c']) addPreset(t, id)
    let active = 0
    let peak = 0
    const probe = vi.fn(async (url: string) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return url.includes('b.example') ? 'fail' : VOL('-10')
    })
    await checkAllPresets(t.db, probe)
    expect(peak).toBe(1)
    expect(probe).toHaveBeenCalledTimes(3)
    const all = t.db.select().from(presets).all()
    expect(all.map((p) => `${p.id}:${p.status}`).sort()).toEqual(['a:ok', 'b:fail', 'c:ok'])
  })
})

describe('visibility', () => {
  it('users do not see presets with fail_count >= 2, the admin sees all with the status', async () => {
    const t = setup()
    addPreset(t, 'good')
    addPreset(t, 'flaky', 1)
    addPreset(t, 'dead', 2)
    await addUser(t, 'u@x.io')
    await addUser(t, 'a@x.io', 'admin')
    const user = await login(t, 'u@x.io')
    const admin = await login(t, 'a@x.io')
    const radio = (await (await t.req('/api/app/radio', { cookie: user })).json()) as { presets: { id: string }[] }
    expect(radio.presets.map((p) => p.id).sort()).toEqual(['flaky', 'good'])
    const all = (await (await t.req('/api/admin/presets', { cookie: admin })).json()) as {
      presets: { id: string; status: string; failCount: number; checkedAt: number | null }[]
    }
    expect(all.presets.map((p) => p.id).sort()).toEqual(['dead', 'flaky', 'good'])
    expect(all.presets.find((p) => p.id === 'dead')).toMatchObject({ status: 'fail', failCount: 2, checkedAt: null })
  })

  it('a preset saved with another URL starts clean: no failures, not hidden; the same URL keeps its state', async () => {
    const t = setup()
    addPreset(t, 'dead', 2)
    await addUser(t, 'a@x.io', 'admin')
    const admin = await login(t, 'a@x.io')
    const put = (url: string) =>
      t.req('/api/admin/presets/dead', { cookie: admin, method: 'PUT', json: { name: 'Dead', description: '', url } })
    expect((await put('https://dead.example/stream')).status).toBe(200)
    expect(row(t, 'dead')).toMatchObject({ status: 'fail', failCount: 2 })
    expect((await put('https://new.example/stream')).status).toBe(200)
    expect(row(t, 'dead')).toMatchObject({ status: 'unknown', failCount: 0, checkedAt: null })
  })

  it('admin check endpoints: one preset and all of them', async () => {
    const probe = async (url: string) => (url.includes('a.example') ? VOL('-8') : 'broken')
    const t = setup({ presetProbe: probe })
    addPreset(t, 'a')
    addPreset(t, 'b')
    await addUser(t, 'a@x.io', 'admin')
    const admin = await login(t, 'a@x.io')
    const one = await t.req('/api/admin/presets/a/check', { cookie: admin, method: 'POST' })
    expect(await one.json()).toMatchObject({ id: 'a', status: 'ok', failCount: 0 })
    expect((await t.req('/api/admin/presets/zzz/check', { cookie: admin, method: 'POST' })).status).toBe(404)
    const all = await t.req('/api/admin/presets/check', { cookie: admin, method: 'POST', json: {} })
    expect(all.status).toBe(202)
    await checkAllPresets(t.db, probe)
    expect(row(t, 'b')?.status).toBe('fail')
    await addUser(t, 'u@x.io')
    const user = await login(t, 'u@x.io')
    expect((await t.req('/api/admin/presets/a/check', { cookie: user, method: 'POST' })).status).toBe(403)
  })
})

describe('ffmpegProbe fetches through the safe client', () => {
  const hasFfmpeg = (() => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  })()
  const mp3 = () =>
    hasFfmpeg
      ? execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-f', 'mp3', '-'], {
          maxBuffer: 10_000_000,
        })
      : Buffer.alloc(0)
  const answer = (status: number, headers: Record<string, string>, body = Buffer.alloc(0)) => ({
    status,
    headers,
    body: Readable.from([body]),
    destroy: () => {},
  })

  it.skipIf(!hasFfmpeg)('decodes the bytes the app fetched (ffmpeg gets them on stdin and never opens the URL)', async () => {
    const seen: string[] = []
    const transport: Transport = async (url, pinned) => {
      seen.push(`${url.hostname}@${pinned.address}`)
      return answer(200, { 'content-type': 'audio/mpeg' }, mp3())
    }
    const out = await ffmpegProbe('ffmpeg', 20_000, { resolver: fakeResolver, transport })('http://radio.example/live')
    expect(parseMaxVolume(out)).toBeGreaterThan(-50)
    expect(seen).toEqual(['radio.example@93.184.216.34'])
  })

  it('refuses an internal address before ffmpeg is started (the binary does not even exist here)', async () => {
    const transport: Transport = async () => {
      throw new Error('must not connect')
    }
    const probe = ffmpegProbe('/nonexistent/ffmpeg', 20_000, { resolver: fakeResolver, transport })
    for (const url of [
      'http://localhost/live',
      'http://icecast/x',
      'http://metadata.example/x',
      'http://[::1]/x',
      'file:///etc/passwd',
      'ftp://radio.example/x',
    ]) {
      await expect(probe(url), url).rejects.toMatchObject({ code: 'invalid_url' })
    }
  })

  it('a redirect to an internal address is refused too, and an error status fails the probe', async () => {
    const hops: string[] = []
    const transport: Transport = async (url) => {
      hops.push(url.hostname)
      return url.hostname === 'radio.example' ? answer(302, { location: 'http://localhost:8000/admin' }) : answer(500, {})
    }
    const probe = ffmpegProbe('/nonexistent/ffmpeg', 20_000, { resolver: fakeResolver, transport })
    await expect(probe('http://radio.example/live')).rejects.toMatchObject({ code: 'invalid_url' })
    expect(hops).toEqual(['radio.example'])
    await expect(probe('http://other.example/live')).rejects.toThrow('stream answered 500')
  })

  it('a stream that is not audio fails, not hangs', async () => {
    if (!hasFfmpeg) return
    const transport: Transport = async () => answer(200, {}, Buffer.from('<html>not a stream</html>'))
    await expect(ffmpegProbe('ffmpeg', 20_000, { resolver: fakeResolver, transport })('http://radio.example/x')).rejects.toThrow(
      'ffmpeg exited',
    )
  })
})
