// The client scripts must not run foreign code from the current folder (python3 -I) and must not hang on a stuck server.
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const CLI = resolve('client/agent-radio')
const HOOK = resolve('client/agent-radio-hook.sh')

let dir: string
let server: Server
let sockets: Set<Socket>
let url: string
let hang: boolean

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ar-safety-'))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'work'))
  copyFileSync(CLI, join(dir, 'bin/agent-radio'))
  chmodSync(join(dir, 'bin/agent-radio'), 0o755)
  // a planted module: it would run on `import json` when the current folder is on the module path
  writeFileSync(join(dir, 'work/json.py'), `open(${JSON.stringify(join(dir, 'PWNED'))}, 'w').close()\nraise ImportError('planted')\n`)
  hang = false
  sockets = new Set()
  server = createServer((req, res) => {
    if (hang) return
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      req.url?.startsWith('/api/status') ? '{"up":true,"listeners":1,"listening":true,"lang":"en"}' : '{"status":"aired","replies":[]}',
    )
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  for (const s of sockets) s.destroy()
  await new Promise<void>((r) => server.close(() => r()))
  rmSync(dir, { recursive: true, force: true })
})

function exec(cmd: string, args: string[], input: string, extraEnv: Record<string, string> = {}) {
  const started = Date.now()
  return new Promise<{ code: number | null; out: string; ms: number }>((done) => {
    const p = spawn(cmd, args, {
      cwd: join(dir, 'work'),
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        AGENT_RADIO_URL: url,
        AGENT_RADIO_KEY: 'ar_testkey123456',
        ...extraEnv,
      },
    })
    let out = ''
    p.stdout.on('data', (d) => {
      out += d
    })
    p.on('close', (code) => done({ code, out, ms: Date.now() - started }))
    p.stdin.on('error', () => {})
    p.stdin.end(input)
  })
}

describe('python3 runs isolated (-I): nothing from the current folder is executed', () => {
  it('the CLI (say, inbox) does not import a json.py from the current folder', async () => {
    const r = await exec('sh', [CLI, 'say', 'hello'], '', { AGENT_RADIO_JSON_TOOL: 'python3' })
    expect(r.code).toBe(0)
    expect(r.out).toContain('aired')
    const i = await exec('sh', [CLI, 'inbox', '--session', 'abc'], '', { AGENT_RADIO_JSON_TOOL: 'python3' })
    expect(i.code).toBe(0)
    expect(existsSync(join(dir, 'PWNED'))).toBe(false)
  })

  it('the hook (stop and post) does not import a json.py from the current folder', async () => {
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`)
    const input = JSON.stringify({ transcript_path: transcript, session_id: 'sess-1' })
    const stop = await exec('sh', [HOOK, 'stop'], input)
    // the guard still works: someone listens and nothing was said
    expect(JSON.parse(stop.out).decision).toBe('block')
    await exec('sh', [HOOK, 'post'], input)
    expect(existsSync(join(dir, 'PWNED'))).toBe(false)
  })
})

describe('a hanging server', () => {
  it('costs the hook only a couple of seconds, silently, and exits 0', async () => {
    hang = true
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`)
    const input = JSON.stringify({ transcript_path: transcript, session_id: 'sess-1' })
    const post = await exec('sh', [HOOK, 'post'], input)
    expect(post.code).toBe(0)
    expect(post.out).toBe('')
    expect(post.ms).toBeLessThan(6000)
    const stop = await exec('sh', [HOOK, 'stop'], input)
    expect(stop.code).toBe(0)
    expect(stop.out).toBe('')
    expect(stop.ms).toBeLessThan(9000)
  }, 30_000)

  it('the CLI inbox without a wait honours AGENT_RADIO_TIMEOUT', async () => {
    hang = true
    const r = await exec('sh', [CLI, 'inbox', '--session', 'abc'], '', { AGENT_RADIO_TIMEOUT: '1' })
    expect(r.code).toBe(0)
    expect(r.ms).toBeLessThan(4000)
  }, 30_000)
})

describe('agent-radio play', () => {
  it('sends files whose names hold commas, semicolons, quotes and backslashes', async () => {
    const bodies: string[] = []
    server.removeAllListeners('request')
    server.on('request', (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('latin1'))
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"aired"}')
      })
    })
    const names = ['a,b.mp3', 'a;type=text.mp3', 'q"uote.mp3', 'back\\slash.mp3']
    for (const [i, name] of names.entries()) {
      const f = join(dir, name)
      writeFileSync(f, `AUDIO-${i}`)
      const r = await exec('sh', [CLI, 'play', f], '')
      expect(r.out, name).toContain('on air')
    }
    expect(bodies).toHaveLength(4)
    for (const [i, b] of bodies.entries()) expect(b).toContain(`AUDIO-${i}`)
  })
})
