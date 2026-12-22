// scripts/acceptance.sh: the refusals against production (before anything is changed) and the key that stays out of argv.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve('scripts/acceptance.sh')
let server: Server | undefined
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

function run(base: string, env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'ar-acc-'))
  const prodEnv = join(home, 'prod.env')
  writeFileSync(prodEnv, 'PORT=8790\nPUBLIC_URL=https://radio.example.org\n')
  const r = spawnSync('bash', [SCRIPT, base], {
    env: { PATH: process.env.PATH ?? '', HOME: home, ACCEPT_KEY: 'k', ACCEPT_PROD_ENV: prodEnv, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
  return { code: r.status, err: r.stderr }
}

describe('acceptance.sh refuses production', () => {
  it('needs ACCEPT_PROJECT and refuses agent-radio', () => {
    expect(run('http://127.0.0.1:8796', {}).err).toContain('ACCEPT_PROJECT is not set')
    const r = run('http://127.0.0.1:8796', { ACCEPT_PROJECT: 'agent-radio' })
    expect(r.code).toBe(2)
    expect(r.err).toContain('production project')
  })

  it('refuses a compose command of the production project, whatever ACCEPT_PROJECT says', () => {
    const r = run('http://127.0.0.1:8796', {
      ACCEPT_PROJECT: 'x-staging',
      ACCEPT_COMPOSE: 'docker compose -p agent-radio --env-file .env -f compose.yaml',
    })
    expect(r.code).toBe(2)
    expect(r.err).toContain('production project')
  })

  it('refuses the production port and the production PUBLIC_URL', () => {
    const port = run('http://10.0.0.5:8790', { ACCEPT_PROJECT: 'x-staging' })
    expect(port.code).toBe(2)
    expect(port.err).toContain('production port')
    const url = run('https://radio.example.org', { ACCEPT_PROJECT: 'x-staging' })
    expect(url.code).toBe(2)
    expect(url.err).toContain('PUBLIC_URL')
  })

  it('refuses a station whose listen URL is https, before it changes anything', async () => {
    server = createServer((_req, res) => {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ up: true, station: { id: 's1', listenUrl: 'https://other.example.net/stream/s1.mp3?k=t' } }))
    })
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const out = await new Promise<{ code: number | null; err: string }>((done) => {
      const p = spawn('bash', [SCRIPT, base], {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: tmpdir(),
          ACCEPT_KEY: 'k',
          ACCEPT_PROJECT: 'x-staging',
          ACCEPT_PROD_ENV: '/nonexistent',
        },
      })
      let err = ''
      p.stderr.on('data', (d) => {
        err += d
      })
      p.on('close', (code) => done({ code, err }))
    })
    expect(out.code).toBe(2)
    expect(out.err).toContain('https')
  })
})

describe('the API key stays out of argv', () => {
  it('no curl in deploy.sh / acceptance.sh puts the key into an argument', () => {
    for (const f of ['scripts/deploy.sh', 'scripts/acceptance.sh']) {
      const text = readFileSync(resolve(f), 'utf8')
      const bad = text.split('\n').filter((l) => /-H\s+"Authorization: Bearer \$/.test(l))
      expect(bad, f).toEqual([])
    }
  })
})
