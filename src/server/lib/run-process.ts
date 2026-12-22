// One way to run a child process (ffmpeg, ffprobe, piper): a deadline with SIGKILL, bounded stderr, no waiting for pipes a grandchild may still hold.
// It resolves with how the process ended and never rejects for a non-zero exit: every caller words its own error. It rejects only when the
// process cannot be started.
import { type ChildProcess, spawn } from 'node:child_process'

export interface RunOptions {
  timeoutMs: number
  // what the caller does with the child's stdin: 'ignore' (default) or 'pipe' (use onSpawn to write to it)
  stdin?: 'ignore' | 'pipe'
  // keep the stdout text (ffprobe's JSON); otherwise it is dropped
  captureStdout?: boolean
  // how many of the last stderr characters are kept
  stderrMax: number
  onSpawn?: (child: ChildProcess) => void
}

export interface RunResult {
  code: number | null
  // set when the process was killed (at the deadline)
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export function runProcess(bin: string, args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, {
      stdio: [opts.stdin ?? 'ignore', opts.captureStdout ? 'pipe' : 'ignore', 'pipe'],
      timeout: opts.timeoutMs,
      killSignal: 'SIGKILL',
    })
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return
      done = true
      resolve({ code, signal, stdout, stderr })
    }
    p.stdout?.on('data', (d) => {
      stdout += d
    })
    p.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-opts.stderrMax)
    })
    p.on('error', (e) => {
      done = true
      reject(e)
    })
    // killed at the deadline: do not wait for pipes that a grandchild may still hold open
    p.on('exit', (code, signal) => {
      if (signal) finish(code, signal)
    })
    p.on('close', finish)
    opts.onSpawn?.(p)
  })
}
