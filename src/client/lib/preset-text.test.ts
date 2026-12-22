import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { de } from '../i18n/de'
import { en } from '../i18n/en'
import { ru } from '../i18n/ru'
import { presetDescription } from './preset-text'

const seeded = { url: 'https://ice1.somafm.com/groovesalad-128-mp3', description: 'Эмбиент и даунтемпо · 128 kbps' }

describe('presetDescription', () => {
  it('shows the own language text for a seeded preset', () => {
    expect(presetDescription(seeded, en.radio.presetDesc)).toBe('Ambient and downtempo · 128 kbps')
    expect(presetDescription(seeded, ru.radio.presetDesc)).toBe(seeded.description)
  })
  it('keeps the text of a preset the admin edited (text or URL changed)', () => {
    expect(presetDescription({ ...seeded, description: 'My chill' }, en.radio.presetDesc)).toBe('My chill')
    expect(presetDescription({ ...seeded, url: 'https://example.com/a' }, en.radio.presetDesc)).toBe(seeded.description)
  })
  it('knows every preset the server seeds, as written there now', () => {
    const src = readFileSync('src/server/bootstrap.ts', 'utf8')
    const presets = [...src.matchAll(/description: '([^']+)', url: '([^']+)'/g)].map((m) => ({ description: m[1] ?? '', url: m[2] ?? '' }))
    expect(presets).toHaveLength(3)
    for (const p of presets) expect(Object.values(de.radio.presetDesc)).toContain(presetDescription(p, de.radio.presetDesc))
  })
})
