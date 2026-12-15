// Tests of the voice-reply side of the client: claude_session on say/play, `agent-radio inbox`, and the reply handling of the hook script.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve('client/agent-radio')
const HOOK = resolve('client/agent-radio-hook.sh')
const SID = 'a1b2c3d4-0000-4000-8000-abcdef012345'

interface Seen {
  url: string
  body: string
}
let server: Server
let seen: Seen[]
let url: string
let replyBody: string
let homes: string[]

beforeEach(async () => {
  seen = []
  homes = []
  replyBody = '{"replies":[]}'
  server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({ url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') })
      const body = req.url?.startsWith('/api/replies') ? replyBody : '{"status":"aired","listeners":1}'
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(body)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  for (const h of homes) rmSync(h, { recursive: true, force: true })
  await new Promise<void>((r) => server.close(() => r()))
})

function run(args: string[], env: Record<string, string> = {}, base = url) {
  const home = mkdtempSync(join(tmpdir(), 'ar-cli-'))
  homes.push(home)
  return new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn('sh', [SCRIPT, ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        AGENT_RADIO_URL: base,
        AGENT_RADIO_KEY: 'ar_testkey123456',
        AGENT_RADIO_SESSION: 'my-session',
        AGENT_RADIO_TIMEOUT: '5',
        ...env,
      },
    })
    let out = ''
    p.stdout.on('data', (d) => {
      out += d
    })
    p.on('close', (code) => done({ code, out }))
    p.stdin.on('error', () => {})
    p.stdin.end()
  })
}

const REPLIES = JSON.stringify({
  replies: [
    { id: 'r1', text: 'да, давай', messageText: 'Merge the branch?', createdAt: 1 },
    { id: 'r2', text: 'and one more', messageText: null, createdAt: 2 },
  ],
})

describe('claude_session on say and play', () => {
  for (const tool of ['python3', 'jq', 'sh']) {
    it(`say sends claude_session when the env var is set and omits it otherwise (${tool})`, async () => {
      if (tool !== 'sh' && spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0) return
      await run(['say', 'hi'], { AGENT_RADIO_JSON_TOOL: tool, CLAUDE_CODE_SESSION_ID: SID })
      expect(JSON.parse(seen.at(-1)?.body ?? '{}').claude_session).toBe(SID)
      await run(['say', 'hi'], { AGENT_RADIO_JSON_TOOL: tool })
      expect(JSON.parse(seen.at(-1)?.body ?? '{}')).not.toHaveProperty('claude_session')
      await run(['say', 'hi'], { AGENT_RADIO_JSON_TOOL: tool, CLAUDE_CODE_SESSION_ID: 'bad id"; x' })
      expect(JSON.parse(seen.at(-1)?.body ?? '{}')).not.toHaveProperty('claude_session')
    })
  }

  it('say marks the session as aired (the radio hook reads the mark), only with a valid session id', async () => {
    await run(['say', 'hi'], { CLAUDE_CODE_SESSION_ID: SID })
    expect(existsSync(join(homes.at(-1) ?? '', '.cache/agent-radio/aired', SID))).toBe(true)
    await run(['say', 'hi'])
    expect(existsSync(join(homes.at(-1) ?? '', '.cache/agent-radio/aired'))).toBe(false)
  })

  it('play sends claude_session as a form field', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'ar-play-')), 'a.mp3')
    homes.push(join(f, '..'))
    writeFileSync(f, 'ID3fake')
    await run(['play', f], { CLAUDE_CODE_SESSION_ID: SID })
    expect(seen.at(-1)?.body).toContain('name="claude_session"')
    expect(seen.at(-1)?.body).toContain(SID)
    await run(['play', f])
    expect(seen.at(-1)?.body).not.toContain('claude_session')
  })
})

describe('agent-radio inbox', () => {
  for (const tool of ['python3', 'jq']) {
    it(`prints each reply (${tool})`, async () => {
      if (spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0) return
      replyBody = REPLIES
      const r = await run(['inbox', '--wait', '3'], { AGENT_RADIO_JSON_TOOL: tool, CLAUDE_CODE_SESSION_ID: SID })
      expect(r.code).toBe(0)
      expect(r.out).toBe('voice reply to "Merge the branch?": да, давай\nvoice reply: and one more\n')
      expect(seen.at(-1)?.url).toBe(`/api/replies?session=${SID}&wait=3`)
    })
  }

  it('--json prints the raw answer, --session wins over the env var', async () => {
    replyBody = REPLIES
    const r = await run(['inbox', '--json', '--session', 'other-1'], { CLAUDE_CODE_SESSION_ID: SID })
    expect(JSON.parse(r.out).replies).toHaveLength(2)
    expect(seen.at(-1)?.url).toBe('/api/replies?session=other-1&wait=0')
  })

  it('is silent without a session (no request) and on an empty inbox', async () => {
    const none = await run(['inbox'])
    expect(none).toEqual({ code: 0, out: '' })
    expect(seen).toHaveLength(0)
    const empty = await run(['inbox'], { CLAUDE_CODE_SESSION_ID: SID })
    expect(empty).toEqual({ code: 0, out: '' })
  })

  it('is silent when the server is unreachable', async () => {
    const dead = await new Promise<string>((r) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const u = `http://127.0.0.1:${(s.address() as AddressInfo).port}`
        s.close(() => r(u))
      })
    })
    expect(await run(['inbox'], { CLAUDE_CODE_SESSION_ID: SID }, dead)).toEqual({ code: 0, out: '' })
  })
})

describe('agent-radio-hook.sh replies', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ar-hookr-'))
    mkdirSync(join(dir, 'bin'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // a stand-in agent-radio: `status` as given, `inbox` prints `inbox` (or fails when null)
  function fakeRadio(listening: boolean, inbox: string | null, voiceWait = true) {
    const f = join(dir, 'bin/agent-radio')
    const log = join(dir, 'calls.log')
    writeFileSync(
      f,
      `#!/bin/sh
echo "$*" >>'${log}'
case "$1" in
  status) printf 'radio: online\\nlistening: ${listening ? 'yes' : 'no'}\\nlanguage: en\\nvoice wait: ${voiceWait ? 'yes' : 'no'}\\n' ;;
  inbox) ${inbox === null ? 'exit 1' : 'cat "$0.inbox"'} ;;
esac
`,
    )
    if (inbox !== null) writeFileSync(`${f}.inbox`, inbox)
    chmodSync(f, 0o755)
    return log
  }
  function hook(mode: string, input: object = { session_id: SID }) {
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`)
    const r = spawnSync('sh', [HOOK, mode], {
      input: JSON.stringify({ transcript_path: transcript, ...input }),
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
      encoding: 'utf8',
    })
    return { out: r.stdout.trim(), code: r.status }
  }
  const say = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'agent-radio say "ok"' } }] },
  })

  it('question: denies with the reply as the answer, waiting up to 110 s for the session', async () => {
    const { readFileSync } = await import('node:fs')
    const log = fakeRadio(true, REPLIES)
    // a summary was already sent in this window, so only the reply is left
    const transcript = join(dir, 't.jsonl')
    const entries = [{ type: 'user', message: { role: 'user', content: 'hi' } }, JSON.parse(say)]
    writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n'))
    const r = spawnSync('sh', [HOOK, 'question'], {
      input: JSON.stringify({ transcript_path: transcript, session_id: SID }),
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
      encoding: 'utf8',
    })
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(
      "The user answered by voice through agent-radio (this is the user's own reply",
    )
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('voice reply to "Merge the branch?": да, давай')
    expect(readFileSync(log, 'utf8')).toContain(`inbox --json --session ${SID} --wait 110`)
  })

  it('question: listening but voice wait off -> a pending reply is delivered with --wait 0, no long wait', async () => {
    const { readFileSync } = await import('node:fs')
    const log = fakeRadio(true, REPLIES, false)
    const transcript = join(dir, 't.jsonl')
    writeFileSync(
      transcript,
      [{ type: 'user', message: { role: 'user', content: 'hi' } }, JSON.parse(say)].map((e) => JSON.stringify(e)).join('\n'),
    )
    const r = spawnSync('sh', [HOOK, 'question'], {
      input: JSON.stringify({ transcript_path: transcript, session_id: SID }),
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
      encoding: 'utf8',
    })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain(`inbox --json --session ${SID} --wait 0`)
    expect(calls).not.toContain('--wait 110')
  })

  it('question: the summary guard keeps priority', () => {
    fakeRadio(true, REPLIES)
    const out = JSON.parse(hook('question').out)
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('agent-radio say')
  })

  it('question: no output without replies, or when nobody listens (no waiting: --wait 0)', async () => {
    const { existsSync, readFileSync } = await import('node:fs')
    const transcript = join(dir, 't.jsonl')
    const log = fakeRadio(false, REPLIES)
    // nobody listens: no waiting, but a reply that is already pending is still handed over
    expect(JSON.parse(hook('question').out).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(readFileSync(log, 'utf8')).toContain('--wait 0')
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('--wait 110')
    fakeRadio(true, '{"replies":[]}')
    writeFileSync(
      transcript,
      [{ type: 'user', message: { role: 'user', content: 'hi' } }, JSON.parse(say)].map((e) => JSON.stringify(e)).join('\n'),
    )
    const r = spawnSync('sh', [HOOK, 'question'], {
      input: JSON.stringify({ transcript_path: transcript, session_id: SID }),
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
      encoding: 'utf8',
    })
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })

  it('post and prompt: additionalContext with the matching event name', () => {
    fakeRadio(true, REPLIES)
    const post = JSON.parse(hook('post').out)
    expect(post.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    expect(post.hookSpecificOutput.additionalContext).toContain('The user replied by voice through agent-radio')
    expect(post.hookSpecificOutput.additionalContext).toContain('voice reply: and one more')
    expect(JSON.parse(hook('prompt').out).hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
  })

  it('post: silent without replies, with a failing inbox, or without a session id', () => {
    fakeRadio(true, '{"replies":[]}')
    expect(hook('post').out).toBe('')
    fakeRadio(true, null)
    expect(hook('post')).toEqual({ out: '', code: 0 })
    fakeRadio(true, REPLIES)
    expect(hook('post', {}).out).toBe('')
  })

  it('stop: blocks with the reply even when stop_hook_active is set', () => {
    fakeRadio(true, REPLIES)
    const out = JSON.parse(hook('stop', { session_id: SID, stop_hook_active: true }).out)
    expect(out.decision).toBe('block')
    expect(out.reason).toContain('voice reply to "Merge the branch?"')
  })

  it('stop: still delivers replies when nobody listens', () => {
    fakeRadio(false, REPLIES)
    expect(JSON.parse(hook('stop').out).decision).toBe('block')
  })
})
