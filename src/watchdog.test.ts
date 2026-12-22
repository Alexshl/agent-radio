// scripts/watchdog.sh: failure counting, alert after 2 consecutive failures, rate limit, "recovered", healing (dry), --test-alert. Uses --simulate.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve('scripts/watchdog.sh')
let dir: string
let alerts: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-wd-'))
  alerts = join(dir, 'alerts.txt')
})

function pass(sim: string[], opts: { now?: number; env?: Record<string, string>; args?: string[] } = {}) {
  const r = spawnSync('bash', [SCRIPT, ...(opts.args ?? ['--simulate', sim.join(',')])], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      WATCHDOG_STATE_DIR: join(dir, 'state'),
      WATCHDOG_ENV_FILE: join(dir, 'none.env'),
      WATCHDOG_ALERT_CMD: `printf '%s\\n' "$WATCHDOG_MESSAGE" >> ${alerts}`,
      WATCHDOG_NOW: String(opts.now ?? 1_000_000),
      WATCHDOG_TTS_EVERY: '999999999',
      ...opts.env,
    },
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout + r.stderr }
}
const sent = () => (existsSync(alerts) ? readFileSync(alerts, 'utf8').trim().split('\n').filter(Boolean) : [])

describe('watchdog', () => {
  it('everything fine: exit 0, no alert', () => {
    const r = pass(['front=ok', 'app=ok', 'engine=ok', 'stream=ok'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('all checks passed')
    expect(sent()).toEqual([])
  })

  it('alerts only after 2 consecutive failures, heals, then is rate limited to one per 30 minutes', () => {
    expect(pass(['app=fail']).code).toBe(1)
    expect(sent()).toEqual([])
    const second = pass(['app=fail'], { now: 1_000_060 })
    expect(second.out).toContain('would run: docker compose -p agent-radio restart app')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/PROBLEM: app failed 2 times in a row; restarting app/)
    pass(['app=fail'], { now: 1_000_120 })
    pass(['app=fail'], { now: 1_000_180 })
    expect(sent()).toHaveLength(1)
    pass(['app=fail'], { now: 1_000_060 + 1800 })
    expect(sent()).toHaveLength(2)
  })

  it('passes that were cut off: an alert after 5 in a row, "recovered" when one finishes, their temp files are removed', () => {
    const state = join(dir, 'state')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'pass.unfinished'), '4\n')
    writeFileSync(join(state, 'lo.abc123'), 'x')
    pass(['app=ok'])
    expect(sent()).toEqual([])
    expect(existsSync(join(state, 'lo.abc123'))).toBe(false)
    expect(readFileSync(join(state, 'pass.unfinished'), 'utf8').trim()).toBe('0')
    writeFileSync(join(state, 'pass.unfinished'), '5\n')
    pass(['app=ok'], { now: 1_000_060 })
    expect(sent()).toHaveLength(2)
    expect(sent()[0]).toMatch(/PROBLEM: 5 watchdog passes in a row were cut off/)
    expect(sent()[1]).toMatch(/RECOVERED: the watchdog finishes/)
  })

  it('a single failed pass between good ones never alerts', () => {
    pass(['stream=fail'])
    pass(['stream=ok'], { now: 1_000_060 })
    pass(['stream=fail'], { now: 1_000_120 })
    expect(sent()).toEqual([])
  })

  it('sends "recovered" once when the problem clears', () => {
    pass(['engine=fail'])
    pass(['engine=fail'], { now: 1_000_060 })
    expect(pass(['engine=ok'], { now: 1_000_120 }).code).toBe(0)
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toMatch(/RECOVERED: engine is healthy again/)
    pass(['engine=ok'], { now: 1_000_180 })
    expect(sent()).toHaveLength(2)
  })

  it('a refused AI key: an alert without a restart, at most every 12 hours', () => {
    pass(['llm=fail'])
    const second = pass(['llm=fail'], { now: 1_000_600 })
    expect(second.out).not.toContain('would run')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/PROBLEM: llm failed 2 times in a row\. Last/)
    pass(['llm=fail'], { now: 1_000_600 + 3600 })
    expect(sent()).toHaveLength(1)
    pass(['llm=fail'], { now: 1_000_600 + 43_200 })
    expect(sent()).toHaveLength(2)
    expect(pass(['llm=ok'], { now: 1_050_000 }).code).toBe(0)
    expect(sent()[2]).toMatch(/RECOVERED: llm/)
  })

  it('problems are tracked separately', () => {
    pass(['stream=fail', 'engine=fail'])
    pass(['stream=fail', 'engine=fail'], { now: 1_000_060 })
    expect(sent()).toHaveLength(2)
    expect(sent().some((m) => m.includes('PROBLEM: stream'))).toBe(true)
    expect(sent().some((m) => m.includes('PROBLEM: engine'))).toBe(true)
  })

  it('a down front skips the checks that go through it and heals the front', () => {
    pass(['front=fail', 'app=fail'])
    const r = pass(['front=fail', 'app=fail'], { now: 1_000_060 })
    expect(r.out).toContain('restart front')
    expect(r.out).toContain('skipped')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('PROBLEM: front')
  })

  it('stream trouble escalates: liquidsoap first, then icecast, then the front', () => {
    const t = (n: number) => 1_000_000 + n * 400
    pass(['stream=fail'], { now: t(0) })
    expect(pass(['stream=fail'], { now: t(1) }).out).toContain('restart liquidsoap')
    expect(pass(['stream=fail'], { now: t(2) }).out).toContain('restart icecast')
    expect(pass(['stream=fail'], { now: t(3) }).out).toContain('restart front')
  })

  it('the alert text carries the project; --test-alert sends one and exits', () => {
    const r = pass([], { args: ['--test-alert'], env: { WATCHDOG_PROJECT: 'agent-radio-staging' } })
    expect(r.code).toBe(0)
    expect(sent()[0]).toContain('agent-radio-staging')
    expect(sent()[0]).toContain('test alert')
  })

  it('--dry-run (real checks) runs no alert command and restarts nothing', () => {
    const r = pass([], {
      args: ['--dry-run'],
      env: { WATCHDOG_BASE_URL: 'http://127.0.0.1:9', WATCHDOG_FAILS: '1' },
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('front check failed')
    expect(r.out).toContain('dry run, would')
    expect(sent()).toEqual([])
  })

  it('without WATCHDOG_ALERT_CMD the alert is only logged', () => {
    pass(['app=fail'], { env: { WATCHDOG_ALERT_CMD: '' } })
    const r = pass(['app=fail'], { now: 1_000_060, env: { WATCHDOG_ALERT_CMD: '' } })
    expect(r.out).toContain('ALERT (no WATCHDOG_ALERT_CMD set)')
  })
})

describe('watchdog: alert state, flapping, retries', () => {
  it('a failed alert command is not counted as sent: the next pass tries again', () => {
    const flag = join(dir, 'ok-now')
    const env = { WATCHDOG_ALERT_CMD: `test -f ${flag} && printf '%s\\n' "$WATCHDOG_MESSAGE" >> ${alerts}` }
    pass(['app=fail'], { env })
    const second = pass(['app=fail'], { now: 1_000_060, env })
    expect(second.out).toContain('the alert command failed')
    expect(sent()).toEqual([])
    writeFileSync(flag, '')
    pass(['app=fail'], { now: 1_000_120, env })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('PROBLEM: app')
  })

  it('the alert goes out before the restart', () => {
    pass(['app=fail'])
    const r = pass(['app=fail'], { now: 1_000_060 })
    expect(r.out.indexOf('ALERT: ')).toBeGreaterThan(-1)
    expect(r.out.indexOf('ALERT: ')).toBeLessThan(r.out.indexOf('would run: docker compose'))
  })

  it('recovery clears the alert state; flapping costs at most one extra alert per 30 minutes', () => {
    const t = (min: number) => 1_000_000 + min * 60
    pass(['app=fail'], { now: t(0) })
    pass(['app=fail'], { now: t(1) }) // PROBLEM #1
    pass(['app=ok'], { now: t(2) }) // RECOVERED
    pass(['app=fail'], { now: t(3) })
    pass(['app=fail'], { now: t(4) }) // new problem, but the last alert is only 3 minutes old: held
    expect(sent().filter((m) => m.includes('PROBLEM'))).toHaveLength(1)
    pass(['app=fail'], { now: t(7) }) // 6 minutes after the first one: the one extra alert
    expect(sent().filter((m) => m.includes('PROBLEM'))).toHaveLength(2)
    pass(['app=ok'], { now: t(8) })
    pass(['app=fail'], { now: t(9) })
    pass(['app=fail'], { now: t(10) })
    pass(['app=fail'], { now: t(20) }) // flapping again inside the window: nothing more
    expect(sent().filter((m) => m.includes('PROBLEM'))).toHaveLength(2)
    pass(['app=fail'], { now: t(38) }) // 31 minutes after the last alert, the window is over
    expect(sent().filter((m) => m.includes('PROBLEM'))).toHaveLength(3)
  })

  it('a problem that was never announced gives no RECOVERED message', () => {
    pass(['app=fail'])
    expect(pass(['app=ok'], { now: 1_000_060 }).code).toBe(0)
    expect(sent()).toEqual([])
  })

  it('--test-alert without WATCHDOG_ALERT_CMD exits non-zero and says why', () => {
    const r = pass([], { args: ['--test-alert'], env: { WATCHDOG_ALERT_CMD: '' } })
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('WATCHDOG_ALERT_CMD is not set')
  })

  it('--test-alert fails when the alert command fails', () => {
    expect(pass([], { args: ['--test-alert'], env: { WATCHDOG_ALERT_CMD: 'exit 3' } }).code).not.toBe(0)
  })

  it('--env-file loads the systemd-style env file (the README command)', () => {
    const file = join(dir, 'watchdog.env')
    writeFileSync(file, `WATCHDOG_PROJECT=from-file\nWATCHDOG_ALERT_CMD="printf '%s\\n' "$WATCHDOG_MESSAGE" >> ${alerts}"\nOTHER=ignored\n`)
    const r = pass([], { args: ['--env-file', file, '--test-alert'], env: { WATCHDOG_ALERT_CMD: '' } })
    expect(r.code).toBe(0)
    expect(sent()[0]).toContain('from-file')
  })
})

// real checks against a fake docker / curl / python3 (nothing real is touched)
describe('watchdog with fake tools', () => {
  let bin: string
  let calls: string
  beforeEach(() => {
    bin = join(dir, 'bin')
    calls = join(dir, 'calls.txt')
    mkdirSync(bin)
    const tool = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    // docker: logs DOCKER_HOST and the call; the node snippets are told apart by their text
    tool(
      'docker',
      `echo "host=\${DOCKER_HOST:-} $*" >> ${calls}
case "$*" in
  *tts-test*) exit \${FAKE_TTS_RC:-0} ;;
  *radio.db*) [ "\${FAKE_DB_RC:-0}" = 0 ] || { echo 'SQLITE_CANTOPEN' >&2; exit "$FAKE_DB_RC"; }; exit 0 ;;
esac
exit 0`,
    )
    tool('curl', 'exit 0')
    tool('python3', 'exit 0')
  })
  function real(env: Record<string, string> = {}, now = 1_000_000) {
    const r = spawnSync('bash', [SCRIPT], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: dir,
        WATCHDOG_REPO: dir,
        WATCHDOG_STATE_DIR: join(dir, 'state'),
        WATCHDOG_ENV_FILE: join(dir, 'none.env'),
        WATCHDOG_ALERT_CMD: `printf '%s\\n' "$WATCHDOG_MESSAGE" >> ${alerts}`,
        WATCHDOG_NOW: String(now),
        WATCHDOG_LLM_EVERY: '999999999',
        ...env,
      },
      encoding: 'utf8',
    })
    return { code: r.status, out: r.stdout + r.stderr }
  }

  it('all fine with fakes: exit 0', () => {
    expect(real().code).toBe(0)
  })

  it('a failing voice check is retried on the next pass (not after an hour)', () => {
    real({ FAKE_TTS_RC: '1' }, 1_000_000)
    const second = real({ FAKE_TTS_RC: '1' }, 1_000_060)
    expect(second.out).toContain('tts check failed (2/2)')
    expect(sent()[0]).toContain('PROBLEM: tts')
    // a pass makes it wait again for an hour
    expect(real({}, 1_000_120).code).toBe(0)
    expect(readFileSync(join(dir, 'calls.txt'), 'utf8').match(/tts-test/g)?.length).toBe(3)
    real({}, 1_000_180)
    expect(readFileSync(join(dir, 'calls.txt'), 'utf8').match(/tts-test/g)?.length).toBe(3)
  })

  it('a database that cannot be read is a stream failure, not "no stations"', () => {
    const r = real({ FAKE_DB_RC: '1' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('could not read the stations from the database')
  })

  it('no stations in a readable database is fine', () => {
    expect(real({ FAKE_DB_RC: '0' }).code).toBe(0)
  })

  it('works without .deploy/target (the Docker host itself) and honours it when present', () => {
    real()
    expect(readFileSync(calls, 'utf8')).toMatch(/host= /)
    mkdirSync(join(dir, '.deploy'))
    writeFileSync(join(dir, '.deploy/target'), 'DOCKER_HOST=ssh://tester@remote.invalid\nTARGET_ADDR=10.9.9.9\n')
    real({}, 1_000_100)
    expect(readFileSync(calls, 'utf8')).toContain('host=ssh://tester@remote.invalid')
    real({ NO_TARGET: '1', FAKE_TTS_RC: '0' }, 1_000_200)
    const lines = readFileSync(calls, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('host='))
    expect(lines[lines.length - 1]).toMatch(/^host= /)
  })
})
