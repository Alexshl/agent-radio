import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { de } from './de'
import { en } from './en'
import { et } from './et'
import { lt } from './lt'
import { lv } from './lv'
import { ru } from './ru'
import { sv } from './sv'
import { uk } from './uk'

// Every error code that a browser user can get from /api/app, /api/auth and /api/admin (HttpError / badRequest / `error:` answers in
// src/server, also in the modules those routes call) must have a text in common.errors, in every language. The routes of the agents and of
// the player (api, control, internal, relay, stream, track, web) are not scanned.
const SERVER = join(process.cwd(), 'src/server')
const AGENT_ONLY_FILES = new Set([
  'routes/api.ts',
  'routes/control.ts',
  'routes/internal.ts',
  'routes/relay.ts',
  'routes/stream.ts',
  'routes/track.ts',
  'routes/web.ts',
])

// codes that need no translation, each with the reason
const ALLOWED: Record<string, string> = {
  bad_range: 'a Range request of an <audio> element, never shown',
  too_many_polls: 'the voice long poll of the iOS app',
  invalid_prompt: 'the message names the broken placeholder: the server text is more useful than a general one',
}

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })

function serverCodes(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const add = (code: string, file: string) => found.set(code, (found.get(code) ?? new Set()).add(file))
  for (const file of walk(SERVER).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
    const rel = file.slice(SERVER.length + 1)
    if (AGENT_ONLY_FILES.has(rel)) continue
    const src = readFileSync(file, 'utf8')
    for (const re of [/HttpError\(\s*\d+,\s*'([a-z][a-z0-9_]*)'/g, /badRequest\(\s*'([a-z][a-z0-9_]*)'/g])
      for (const m of src.matchAll(re)) add(m[1] as string, rel)
    // `error: 'x'` answers and result types such as `error: 'a' | 'b'`, and the codes of the LLM errors (`readonly code: 'a' | 'b'`)
    for (const m of src.matchAll(/\berror:\s*((?:'[a-z][a-z0-9_]*'\s*\|?\s*)+)/g))
      for (const c of (m[1] as string).matchAll(/'([a-z0-9_]+)'/g)) add(c[1] as string, rel)
    for (const m of src.matchAll(/readonly code:\s*([^\n]+)/g))
      for (const c of (m[1] as string).matchAll(/'([a-z0-9_]+)'/g)) add(c[1] as string, rel)
  }
  return found
}

describe('server error codes', () => {
  const codes = serverCodes()

  it('the scan finds the codes (guards the scanner itself)', () => {
    for (const known of ['csrf', 'invalid_credentials', 'not_editable', 'unknown_target', 'cap', 'self_lockout'])
      expect(codes.has(known)).toBe(true)
    expect(codes.size).toBeGreaterThan(60)
  })

  for (const [name, dict] of [
    ['ru', ru],
    ['uk', uk],
    ['en', en],
    ['lv', lv],
    ['et', et],
    ['lt', lt],
    ['de', de],
    ['sv', sv],
  ] as const) {
    it(`${name} translates every code a browser user can meet`, () => {
      const missing = [...codes.entries()]
        .filter(([code]) => !(code in ALLOWED) && !(dict.common.errors[code] ?? '').trim())
        .map(([code, files]) => `${code} (${[...files].join(', ')})`)
      expect(missing).toEqual([])
    })
  }

  it('the allow-list has no stale entries', () => {
    for (const code of Object.keys(ALLOWED)) expect(codes.has(code)).toBe(true)
    for (const code of Object.keys(ALLOWED)) expect(en.common.errors[code]).toBeUndefined()
  })
})
