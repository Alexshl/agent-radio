import { describe, expect, it } from 'vitest'
import { runProcess } from './run-process'

describe('runProcess', () => {
  it('returns the exit code, the stdout when asked and the last stderr characters only', async () => {
    const r = await runProcess('sh', ['-c', 'echo out; echo 0123456789 >&2; exit 3'], {
      timeoutMs: 5_000,
      captureStdout: true,
      stderrMax: 4,
    })
    expect(r).toMatchObject({ code: 3, signal: null, stdout: 'out\n', stderr: '789\n' })
  })

  it('drops stdout unless asked to keep it', async () => {
    const r = await runProcess('sh', ['-c', 'echo out'], { timeoutMs: 5_000, stderrMax: 10 })
    expect(r).toMatchObject({ code: 0, stdout: '' })
  })

  it('kills a stuck process with SIGKILL at the deadline', async () => {
    const started = Date.now()
    const r = await runProcess('sleep', ['30'], { timeoutMs: 200, stderrMax: 10 })
    expect(r.signal).toBe('SIGKILL')
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('does not wait for a grandchild that keeps the pipes open after the kill', async () => {
    const started = Date.now()
    const r = await runProcess('sh', ['-c', 'sleep 3 & wait'], { timeoutMs: 200, stderrMax: 10 })
    expect(r.signal).toBe('SIGKILL')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('feeds stdin through onSpawn', async () => {
    const r = await runProcess('cat', [], {
      timeoutMs: 5_000,
      stdin: 'pipe',
      captureStdout: true,
      stderrMax: 10,
      onSpawn: (p) => p.stdin?.end('hello'),
    })
    expect(r.stdout).toBe('hello')
  })

  it('rejects when the program does not exist', async () => {
    await expect(runProcess('/no/such/binary', [], { timeoutMs: 1_000, stderrMax: 10 })).rejects.toThrow()
  })
})
