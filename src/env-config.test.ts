// The environment variables of the app (src/server/config.ts), compose.yaml and .env.example must agree.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (f: string) => readFileSync(resolve(f), 'utf8')
const config = read('src/server/config.ts')
const compose = read('compose.yaml')
const example = read('.env.example')
const dockerfile = read('Dockerfile')

const all = (text: string, re: RegExp) => [...new Set([...text.matchAll(re)].map((m) => m[1] as string))].sort()
const configVars = all(config, /\benv\.([A-Z][A-Z0-9_]*)/g)
const composeVars = all(compose, /\$\{([A-Z][A-Z0-9_]*)/g)
const exampleVars = all(example, /^#?\s*([A-Z][A-Z0-9_]*)=/gm)

// the `environment:` keys of the app service
function serviceBlock(name: string) {
  const start = compose.indexOf(`\n  ${name}:\n`)
  expect(start, `service ${name}`).toBeGreaterThan(-1)
  const rest = compose.slice(start + 1)
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n|\n[a-z]+:\n/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}
const appKeys = all(serviceBlock('app'), /^ {6}([A-Z][A-Z0-9_]*):/gm)
const dockerfileEnv = all(dockerfile, /\b([A-Z][A-Z0-9_]*)=/g)

// read by the app but deliberately NOT set by compose (tools, test hooks, defaults that fit the container, or unused)
const NOT_IN_COMPOSE: Record<string, string> = {
  DB_PATH: 'defaults to $DATA_DIR/radio.db',
  ENGINE_SHARED_DIR: 'default /shared is the mount point in the engine container',
  ENGINE_MUSIC_DIR: 'default /music is the mount point in the engine container',
  PIPER_BIN: 'the image has piper in PATH',
  ICECAST_ADMIN_USER: 'default admin',
  WEB_DIR: 'default ./dist/client is where the image puts the build',
  CLIENT_FILES_DIR: 'default ./client is where the image puts the files',
  FFMPEG_BIN: 'the image has ffmpeg in PATH',
  FFPROBE_BIN: 'the image has ffprobe in PATH',
  TTS_PROVIDER: 'unused: piper is the only built-in provider, the setting is not offered',
}

describe('env variables: config.ts, compose.yaml, .env.example', () => {
  it('reads something (the regexes work)', () => {
    expect(configVars.length).toBeGreaterThan(20)
    expect(composeVars.length).toBeGreaterThan(15)
    expect(exampleVars.length).toBeGreaterThan(15)
    expect(appKeys.length).toBeGreaterThan(15)
  })

  it('every variable config.ts reads is set by compose / the Dockerfile or listed as deliberately not set', () => {
    const missing = configVars.filter((v) => !appKeys.includes(v) && !dockerfileEnv.includes(v) && !(v in NOT_IN_COMPOSE))
    expect(missing).toEqual([])
  })

  it('the "not set by compose" list is honest: none of them is set there', () => {
    expect(Object.keys(NOT_IN_COMPOSE).filter((v) => appKeys.includes(v))).toEqual([])
  })

  it('every variable compose passes to the app is read by config.ts', () => {
    expect(appKeys.filter((v) => !configVars.includes(v))).toEqual([])
  })

  it('every compose variable (dollar-brace) read from the host environment is documented in .env.example', () => {
    expect(composeVars.filter((v) => !exampleVars.includes(v))).toEqual([])
  })

  it('.env.example lists nothing compose does not read', () => {
    const native = ['COMPOSE_PROFILES', 'COMPOSE_PROJECT_NAME']
    expect(exampleVars.filter((v) => !composeVars.includes(v) && !native.includes(v))).toEqual([])
  })

  it('TTS_PROVIDER is gone from compose and .env.example', () => {
    expect(compose).not.toContain('TTS_PROVIDER')
    expect(example).not.toContain('TTS_PROVIDER')
  })
})
