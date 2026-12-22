// scripts/deploy.sh (prod and rollback) in a throwaway git repo with a fake docker / curl / python3: lock, rollback images, state file.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

let root: string
let repo: string
let fake: string
let bin: string

// images are files <fake>/img/<repo>__<tag> = "<id> <created counter>"; compose `build` creates `latest` with a new id
const FAKE_DOCKER = `#!/bin/bash
echo "$*" | head -n 1 | cut -c1-120 >> "$FAKE_ROOT/calls.txt"
img() { echo "$FAKE_ROOT/img/\${1/:/__}"; }
case $1 in
  tag) cp "$(img "$2")" "$(img "$3")" ;;
  rmi) rm -f "$(img "$2")" ;;
  image)
    shift
    case $1 in
      inspect)
        [ "$2" = -f ] && { f=$3; n=$4; } || { f=""; n=$2; }
        [ -f "$(img "$n")" ] || exit 1
        read -r id created < "$(img "$n")"
        case $f in *Id*) echo "$id" ;; *Created*) echo "$created" ;; esac
        ;;
      ls)
        for f in "$FAKE_ROOT"/img/*; do [ -e "$f" ] && basename "$f" | sed 's/^.*__//'; done
        ;;
    esac
    ;;
  ps) echo "$FAKE_IN_USE" ;;
  inspect) echo "hash-ok" ;;
  compose)
    shift
    while [ $# -gt 0 ]; do case $1 in -p | --env-file | -f) shift 2 ;; *) break ;; esac; done
    sub=$1
    shift
    case $sub in
      build)
        n=$(($(cat "$FAKE_ROOT/counter" 2>/dev/null || echo 0) + 1))
        echo $n > "$FAKE_ROOT/counter"
        echo "sha256:img$n $(printf '%05d' $n)" > "$(img agent-radio-app:latest)"
        ;;
      config) [ "$1" = --hash ] && echo "$2 hash-ok" ;;
      ps) case "$*" in *running*) ;; *) echo cid ;; esac ;;
      exec)
        case "$*" in *listen_token*) [ "$FAKE_STATION" = 1 ] && echo "http://127.0.0.1:8790/stream/x.mp3?k=t" ;; esac
        ;;
    esac
    ;;
esac
exit 0`

const sh = (cwd: string, cmd: string) => spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' })
const git = (cmd: string) => sh(repo, `git -c user.name=t -c user.email=t@t.invalid ${cmd}`)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ar-dep-'))
  repo = join(root, 'repo')
  fake = join(root, 'fake')
  bin = join(root, 'bin')
  for (const d of [repo, join(fake, 'img'), bin, join(repo, 'liquidsoap'), join(repo, 'deploy')]) mkdirSync(d, { recursive: true })
  cpSync(resolve('scripts'), join(repo, 'scripts'), { recursive: true })
  writeFileSync(join(repo, 'compose.yaml'), 'services: {}\n')
  writeFileSync(join(repo, 'liquidsoap/radio.liq'), '# liq\n')
  writeFileSync(join(repo, 'deploy/Caddyfile'), '# caddy\n')
  writeFileSync(join(repo, '.gitignore'), '.deploy/\n.env\n')
  writeFileSync(join(repo, '.env'), 'PORT=8790\n')
  for (const t of ['docker', 'curl', 'python3']) {
    writeFileSync(join(bin, t), t === 'docker' ? FAKE_DOCKER : `#!/bin/bash\nexit \${FAKE_${t === 'python3' ? 'PROBE' : 'CURL'}_RC:-0}\n`)
    chmodSync(join(bin, t), 0o755)
  }
  git('init -q -b main && git add -A && git commit -q -m one')
  sh(root, `git init -q --bare origin.git && git -C repo remote add origin ${join(root, 'origin.git')} && git -C repo push -q origin main`)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function head() {
  return git('rev-parse HEAD').stdout.trim()
}
function newCommit(n: string) {
  writeFileSync(join(repo, `f-${n}.txt`), n)
  git(`add -A && git commit -q -m ${n} && git push -q origin main`)
}
function env(extra: Record<string, string> = {}) {
  return { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: root, FAKE_ROOT: fake, FAKE_IN_USE: '', FAKE_STATION: '0', ...extra }
}
function deploy(args: string[], extra: Record<string, string> = {}) {
  mkdirSync(join(repo, '.deploy'), { recursive: true })
  writeFileSync(join(repo, '.deploy', `passed-${head()}`), 'ok\n')
  const r = spawnSync('bash', [...(process.env.DBG ? ['-x'] : []), join(repo, 'scripts/deploy.sh'), ...args], {
    cwd: repo,
    env: env(extra),
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout + r.stderr }
}
const tags = () =>
  readdirSync(join(fake, 'img'))
    .map((f) => f.replace(/^.*__/, ''))
    .sort()
const idOf = (tag: string) => readFileSync(join(fake, `img/agent-radio-app__${tag}`), 'utf8').split(' ')[0]
const state = () => readFileSync(join(repo, '.deploy/prod-state'), 'utf8')

describe('deploy.sh prod: rollback images', () => {
  it('tags by commit, sets previous from a good running image only, survives repeated failed deploys', () => {
    const a = head()
    const first = deploy(['prod', '--allow-listener-drop'])
    expect(first.code, first.out).toBe(0)
    expect(tags()).toEqual(['latest', a.slice(0, 12)].sort())
    expect(state()).toContain('smoke=ok')
    const idA = idOf('latest')

    newCommit('b')
    const b = head()
    expect(deploy(['prod']).code).toBe(0)
    expect(idOf('previous')).toBe(idA)
    const idB = idOf('latest')
    expect(idOf(b.slice(0, 12))).toBe(idB)

    // C fails its smoke check: previous stays B (the last good one), and the state says C is unproven
    newCommit('c')
    const failed = deploy(['prod'], { FAKE_STATION: '1', FAKE_PROBE_RC: '1' })
    expect(failed.code).not.toBe(0)
    expect(idOf('previous')).toBe(idB)
    expect(state()).toContain('smoke=pending')

    // D on top of the failed C: C is not good, previous must stay B
    newCommit('d')
    expect(deploy(['prod']).code).toBe(0)
    expect(idOf('previous')).toBe(idB)
    expect(state()).toContain('smoke=ok')
  }, 120_000)

  it('keeps the newest 3 commit-tagged images and never removes one that a container uses', () => {
    const shas: string[] = [head()]
    const short = (i: number) => (shas[i] as string).slice(0, 12)
    deploy(['prod', '--allow-listener-drop'])
    for (const n of ['b', 'c', 'd', 'e']) {
      newCommit(n)
      shas.push(head())
      expect(deploy(['prod'], { FAKE_IN_USE: `agent-radio-app:${short(0)}` }).code).toBe(0)
    }
    const commitTags = tags().filter((t) => /^[0-9a-f]{12}$/.test(t))
    // the three newest (c, d, e), plus the oldest one (a), which a container uses
    expect(commitTags.sort()).toEqual([0, 2, 3, 4].map(short).sort())
    expect(tags()).not.toContain(short(1))
  }, 180_000)
})

describe('deploy.sh rollback and lock', () => {
  it('rollback restores the previous image, says what it does not restore, updates the state', () => {
    const a = head()
    deploy(['prod', '--allow-listener-drop'])
    const idA = idOf('latest')
    newCommit('b')
    deploy(['prod'])
    const r = deploy(['rollback'])
    expect(r.code, r.out).toBe(0)
    expect(idOf('latest')).toBe(idA)
    expect(r.out).toMatch(/NOT restored: .*radio\.liq.*Caddyfile.*compose\.yaml/)
    expect(state()).toContain(`sha=${a.slice(0, 12)}`)
  }, 120_000)

  it('a second run while one holds the lock stops at once with a clear message', async () => {
    mkdirSync(join(repo, '.deploy'), { recursive: true })
    const holder = spawn('flock', ['-n', join(repo, '.deploy/deploy.lock'), 'sleep', '20'])
    await new Promise((r) => setTimeout(r, 1500))
    for (const mode of [['staging'], ['prod'], ['rollback']]) {
      const r = spawnSync('bash', [join(repo, 'scripts/deploy.sh'), ...mode], { cwd: repo, env: env(), encoding: 'utf8' })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('another deploy')
    }
    holder.kill()
    expect(existsSync(join(repo, '.deploy/deploy.lock'))).toBe(true)
  }, 60_000)
})
