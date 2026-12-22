// Migrations on a database that already holds data: migration 0015 rebuilds the replies table (drop + rename), so rows, links and indexes must survive it.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, describe, expect, it } from 'vitest'

const MIGRATIONS = './migrations'
let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

// a copy of the migrations folder that stops after the migration with this tag
function migrationsUpTo(tag: string) {
  const out = join(dir, 'partial')
  mkdirSync(join(out, 'meta'), { recursive: true })
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
  const last = journal.entries.findIndex((e) => e.tag === tag)
  expect(last, `migration ${tag} exists`).toBeGreaterThan(0)
  journal.entries = journal.entries.slice(0, last + 1)
  writeFileSync(join(out, 'meta/_journal.json'), JSON.stringify(journal))
  for (const e of journal.entries) cpSync(join(MIGRATIONS, `${e.tag}.sql`), join(out, `${e.tag}.sql`))
  return out
}

// inserts a row; NOT NULL columns without a default that the test does not care about get a dummy value
function insert(sqlite: Database.Database, table: string, values: Record<string, unknown>) {
  const cols = sqlite.pragma(`table_info(${table})`) as { name: string; type: string; notnull: number; dflt_value: unknown }[]
  const row: Record<string, unknown> = { ...values }
  for (const c of cols) {
    if (c.name in row || !c.notnull || c.dflt_value !== null) continue
    row[c.name] = /int|real/i.test(c.type) ? 0 : 'x'
  }
  const names = Object.keys(row)
  sqlite.prepare(`insert into ${table} (${names.join(',')}) values (${names.map(() => '?').join(',')})`).run(...Object.values(row))
}

describe('migration 0015 (reply routing) on a database with data', () => {
  it('keeps users, messages and replies, adds the routing columns empty, and keeps the cascade and the index', () => {
    dir = mkdtempSync(join(tmpdir(), 'ar-migrations-'))
    const sqlite = new Database(join(dir, 'app.db'))
    sqlite.pragma('foreign_keys = ON')
    const db = drizzle(sqlite)
    migrate(db, { migrationsFolder: migrationsUpTo('0014_wait_voice_reply') })
    expect(sqlite.pragma('table_info(replies)') as { name: string }[]).not.toContainEqual(expect.objectContaining({ name: 'route_method' }))

    const now = '2026-01-01T00:00:00.000Z'
    insert(sqlite, 'users', { id: 'u1', email: 'u1@x.io', created_at: now })
    insert(sqlite, 'messages', {
      id: 'm1',
      user_id: 'u1',
      session: 's',
      text: 'hello',
      status: 'aired',
      created_at: now,
      claude_session: 'c1',
    })
    insert(sqlite, 'messages', {
      id: 'm2',
      user_id: 'u1',
      session: 's',
      text: 'again',
      status: 'aired',
      created_at: now,
      claude_session: 'c1',
    })
    insert(sqlite, 'replies', {
      id: 'r1',
      user_id: 'u1',
      message_id: 'm1',
      claude_session: 'c1',
      text: 'answer one',
      audio_path: '/data/replies/r1.webm',
      status: 'delivered',
      error: null,
      created_at: now,
      delivered_at: now,
    })
    insert(sqlite, 'replies', {
      id: 'r2',
      user_id: 'u1',
      message_id: 'm2',
      claude_session: 'c1',
      text: null,
      status: 'failed',
      error: 'boom',
      created_at: now,
    })

    // everything that is left (0015 and later) on the same file
    migrate(db, { migrationsFolder: MIGRATIONS })

    expect(sqlite.prepare('select count(*) n from users').get()).toEqual({ n: 1 })
    expect(sqlite.prepare('select count(*) n from messages').get()).toEqual({ n: 2 })
    const rows = sqlite.prepare('select * from replies order by id').all() as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: 'r1',
      user_id: 'u1',
      message_id: 'm1',
      claude_session: 'c1',
      text: 'answer one',
      audio_path: '/data/replies/r1.webm',
      status: 'delivered',
      error: null,
      created_at: now,
      delivered_at: now,
      route_method: null,
      route_confidence: null,
      route_reason: null,
      route_target: null,
    })
    expect(rows[1]).toMatchObject({ id: 'r2', status: 'failed', error: 'boom', delivered_at: null })

    // the rebuilt table still cascades from its message, takes a reply without a message, and keeps its index
    expect(
      (sqlite.pragma('table_info(replies)') as { name: string; notnull: number }[]).find((c) => c.name === 'message_id')?.notnull,
    ).toBe(0)
    sqlite.prepare("insert into replies (id, user_id, status, created_at) values ('r3', 'u1', 'draft', ?)").run(now)
    sqlite.prepare("delete from messages where id = 'm1'").run()
    expect((sqlite.prepare('select id from replies order by id').all() as { id: string }[]).map((r) => r.id)).toEqual(['r2', 'r3'])
    expect(sqlite.prepare("select name from sqlite_master where type = 'index' and name = 'replies_session_status'").all()).toHaveLength(1)
    expect(sqlite.prepare('select count(*) n from route_log').get()).toEqual({ n: 0 })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    sqlite.close()
  })
})
