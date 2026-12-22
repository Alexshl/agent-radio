// The three built-in presets are seeded by the server (src/server/bootstrap.ts) with one description for everybody: English now, Russian in older
// databases. The user sees the text of their own language, but only while the preset is exactly a seeded one (same URL, one of those texts): a preset the admin
// edited keeps its own words.
export type PresetDescKey = 'groovesalad' | 'dronezone' | 'paradise'

const SEEDED: Record<PresetDescKey, { url: string; descriptions: string[] }> = {
  groovesalad: {
    url: 'https://ice1.somafm.com/groovesalad-128-mp3',
    descriptions: ['Эмбиент и даунтемпо · 128 kbps', 'Ambient and downtempo · 128 kbps'],
  },
  dronezone: {
    url: 'https://ice1.somafm.com/dronezone-128-mp3',
    descriptions: ['Атмосферный эмбиент без ритма', 'Atmospheric ambient, no beat'],
  },
  paradise: { url: 'http://stream.radioparadise.com/mp3-128', descriptions: ['Эклектика без рекламы', 'Eclectic mix, no ads'] },
}

export function presetDescription(p: { url: string; description: string }, texts: Record<PresetDescKey, string>): string {
  for (const key of Object.keys(SEEDED) as PresetDescKey[]) {
    const s = SEEDED[key]
    if (p.url === s.url && s.descriptions.includes(p.description)) return texts[key]
  }
  return p.description
}
