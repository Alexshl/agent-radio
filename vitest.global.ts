// One temp root per test run: every test directory (os.tmpdir() honours TMPDIR) lives in it and is removed when the run ends.
// The root is on disk (~/.cache), not in /tmp, which may be RAM; VITEST_TMP_BASE overrides the base.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export default function setup() {
  const base = process.env.VITEST_TMP_BASE ?? join(homedir(), '.cache', 'agent-radio-tests')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'run-'))
  const prev = process.env.TMPDIR
  process.env.TMPDIR = root
  return () => {
    if (prev === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = prev
    rmSync(root, { recursive: true, force: true })
  }
}
