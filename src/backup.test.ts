// scripts/backup.sh and scripts/restore.sh against a fake `docker` that runs the container commands on a local folder (nothing real is touched).
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const BACKUP = resolve('scripts/backup.sh')
const RESTORE = resolve('scripts/restore.sh')
let dir: string
let fake: string // plays the container file system: <fake>/data, <fake>/tmp, <fake>/music
let out: string
let calls: string

// The fake docker: `docker compose -p P --env-file E -f F <sub> ...`; container paths /data /tmp /music live under $FAKE_ROOT.
const FAKE_DOCKER = `#!/bin/bash
shift # compose
while [ $# -gt 0 ]; do
  case $1 in -p | --env-file | -f) shift 2 ;; *) break ;; esac
done
sub=$1
shift
echo "$sub $*" | head -n 1 | cut -c1-80 >> "$FAKE_ROOT/calls.txt"
map() {
  local a=$1 i
  for i in 1 2; do a=$(printf '%s' "$a" | sed -E "s#(^|[ ':])/(data|music|tmp)([/ ':]|$)#\\1$FAKE_ROOT/\\2\\3#g"); done
  printf '%s' "$a"
}
case $sub in
  stop | up) exit 0 ;;
  cp)
    src=\${1#app:}
    cp "$(map "$src")" "$2"
    ;;
  exec | run)
    entry=""
    while [ $# -gt 0 ]; do
      case $1 in
        -T | --rm | --no-deps) shift ;;
        -e | -u) shift 2 ;;
        --entrypoint) entry=$2; shift 2 ;;
        *) break ;;
      esac
    done
    shift # the service name (app)
    [ -z "$entry" ] || set -- "$entry" "$@"
    args=()
    for a in "$@"; do args+=("$(map "$a")"); done
    exec "\${args[@]}"
    ;;
esac
`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-bk-'))
  fake = join(dir, 'fake')
  out = join(dir, 'out')
  calls = join(fake, 'calls.txt')
  for (const d of ['bin', 'fake/data/piper', 'fake/tmp', 'fake/music/uploads', 'out']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'bin/docker'), FAKE_DOCKER)
  chmodSync(join(dir, 'bin/docker'), 0o755)
  writeFileSync(join(fake, 'data/app-secret'), 'secret-1\n', { mode: 0o600 })
  writeFileSync(join(fake, 'data/piper/model.onnx'), 'big model')
  writeFileSync(join(fake, 'music/uploads/song.mp3'), 'mp3')
  const db = new Database(join(fake, 'data/radio.db'))
  db.pragma('journal_mode = WAL')
  db.exec("create table t (id integer primary key, v text); insert into t (v) values ('one'), ('two')")
  db.close()
  writeFileSync(join(dir, 'env'), 'X=1\n')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [script, ...args], {
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: dir,
      FAKE_ROOT: fake,
      PROJECT: 'agent-radio-test',
      ENV_FILE: join(dir, 'env'),
      NO_TARGET: '1',
      ...env,
    },
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout + r.stderr }
}
const names = () => readdirSync(out).sort()
const rows = (file: string) => {
  const db = new Database(file, { readonly: true })
  const r = db.prepare('select v from t order by id').all() as { v: string }[]
  db.close()
  return r.map((x) => x.v)
}

describe('backup.sh', () => {
  it('writes a checked database copy and the data archive (no models); uploads only with --with-uploads', () => {
    const r = run(BACKUP, [out])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('uploaded music (MUSIC_DIR/uploads) is not included')
    const [db, data] = [names().find((n) => n.startsWith('radio-')), names().find((n) => n.startsWith('data-'))]
    expect(db && data).toBeTruthy()
    expect(names().some((n) => n.startsWith('uploads-'))).toBe(false)
    expect(rows(join(out, db as string))).toEqual(['one', 'two'])
    expect(statSync(join(out, db as string)).mode & 0o777).toBe(0o600)
    const list = spawnSync('tar', ['tzf', join(out, data as string)], { encoding: 'utf8' }).stdout
    expect(list).toContain('app-secret')
    expect(list).not.toContain('piper')
    expect(list).not.toContain('radio.db')
    expect(readdirSync(join(fake, 'tmp'))).toEqual([]) // the container temp copy is removed

    const r2 = run(BACKUP, ['--with-uploads', out])
    expect(r2.code, r2.out).toBe(0)
    const up = names().filter((n) => n.startsWith('uploads-'))
    expect(up).toHaveLength(1)
    expect(spawnSync('tar', ['tzf', join(out, up[0] as string)], { encoding: 'utf8' }).stdout).toContain('uploads/song.mp3')
  })

  it('a broken database fails loudly and leaves no partial files', () => {
    writeFileSync(join(fake, 'data/radio.db'), Buffer.alloc(8192, 7))
    const r = run(BACKUP, [out])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('FAILED')
    expect(names()).toEqual([])
  })

  it('rotation keeps the newest N and one per month, touches only its own file names', () => {
    const stamps = [
      '20260105-010101',
      '20260110-010101',
      '20260120-010101',
      '20260210-010101',
      '20260215-010101',
      '20260310-010101',
      '20260315-010101',
      '20260316-010101',
    ]
    for (const s of stamps) {
      writeFileSync(join(out, `radio-${s}.db`), 'x')
      writeFileSync(join(out, `data-${s}.tar.gz`), 'x')
    }
    writeFileSync(join(out, 'radio-notes.db'), 'mine')
    writeFileSync(join(out, 'radio-20260105-010101.db.bak'), 'mine')
    writeFileSync(join(out, 'photos.tar.gz'), 'mine')
    const r = run(BACKUP, ['--rotate-only', out], { BACKUP_KEEP_LAST: '2', BACKUP_KEEP_MONTHS: '2' })
    expect(r.code, r.out).toBe(0)
    // newest 2: 0316, 0315; newest of the 2 most recent months: March (0316, kept already) and February (0215)
    expect(names().filter((n) => /^radio-\d{8}-\d{6}\.db$/.test(n))).toEqual([
      'radio-20260215-010101.db',
      'radio-20260315-010101.db',
      'radio-20260316-010101.db',
    ])
    expect(names().filter((n) => n.startsWith('data-'))).toEqual([
      'data-20260215-010101.tar.gz',
      'data-20260315-010101.tar.gz',
      'data-20260316-010101.tar.gz',
    ])
    expect(names()).toEqual(expect.arrayContaining(['radio-notes.db', 'radio-20260105-010101.db.bak', 'photos.tar.gz']))
  })
})

describe('restore.sh', () => {
  function backupNow() {
    const r = run(BACKUP, ['--with-uploads', out])
    expect(r.code, r.out).toBe(0)
    return {
      db: join(out, names().find((n) => n.startsWith('radio-')) as string),
      data: join(out, names().find((n) => n.startsWith('data-')) as string),
      uploads: join(out, names().find((n) => n.startsWith('uploads-')) as string),
    }
  }

  it('without --yes it changes nothing', () => {
    const b = backupNow()
    const r = run(RESTORE, [b.db])
    expect(r.code).toBe(2)
    expect(r.out).toContain('nothing changed')
    expect(readFileSync(calls, 'utf8')).not.toContain('stop')
  })

  it('stops the app, replaces the database, removes stale -wal/-shm, restores app-secret and permissions, starts the app', () => {
    const b = backupNow()
    // the live state drifts: other rows, other secret, stale journal files, loose permissions
    const live = new Database(join(fake, 'data/radio.db'))
    live.exec("insert into t (v) values ('after the backup')")
    live.close()
    writeFileSync(join(fake, 'data/radio.db-wal'), 'stale')
    writeFileSync(join(fake, 'data/radio.db-shm'), 'stale')
    writeFileSync(join(fake, 'data/app-secret'), 'secret-2\n')
    chmodSync(join(fake, 'data/app-secret'), 0o644)
    rmSync(join(fake, 'music/uploads/song.mp3'))

    const r = run(RESTORE, ['--yes', b.db, b.data, b.uploads])
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('integrity_check: ok')
    expect(rows(join(fake, 'data/radio.db'))).toEqual(['one', 'two'])
    // the stale files are gone (the integrity check of the restored file may create fresh, empty ones)
    for (const f of ['data/radio.db-wal', 'data/radio.db-shm']) {
      if (existsSync(join(fake, f))) expect(readFileSync(join(fake, f), 'utf8')).not.toBe('stale')
    }
    expect(readFileSync(join(fake, 'data/app-secret'), 'utf8')).toBe('secret-1\n')
    expect(statSync(join(fake, 'data/app-secret')).mode & 0o777).toBe(0o600)
    expect(statSync(join(fake, 'data/radio.db')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(fake, 'music/uploads/song.mp3'))).toBe(true)
    const log = readFileSync(calls, 'utf8')
    expect(log.indexOf('stop app')).toBeGreaterThan(-1)
    expect(log.indexOf('stop app')).toBeLessThan(log.indexOf('up -d app'))
  })

  it('a damaged backup is refused and the app is not started', () => {
    const b = backupNow()
    writeFileSync(b.db, Buffer.alloc(8192, 9))
    const r = run(RESTORE, ['--yes', b.db])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('integrity check')
    expect(readFileSync(calls, 'utf8')).not.toContain('up -d app')
  })
})
