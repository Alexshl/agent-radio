// The version of the app: the one in package.json (the Docker image keeps it next to src).
import { readFileSync } from 'node:fs'

function read(): string {
  try {
    const j = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof j.version === 'string' ? j.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export const APP_VERSION = read()
