import { describe, expect, it } from 'vitest'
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
})
