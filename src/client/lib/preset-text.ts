// The three built-in presets are seeded by the server (src/server/bootstrap.ts) with a Russian description. A user of another language
// sees the text of their own language, but only while the preset is exactly the seeded one (same URL, same text): a preset the admin
// edited keeps its own words.
export type PresetDescKey = 'groovesalad' | 'dronezone' | 'paradise'

const SEEDED: Record<PresetDescKey, { url: string; description: string }> = {
  groovesalad: { url: 'https://ice1.somafm.com/groovesalad-128-mp3', description: 'Эмбиент и даунтемпо · 128 kbps' },
  dronezone: { url: 'https://ice1.somafm.com/dronezone-128-mp3', description: 'Атмосферный эмбиент без ритма' },
  paradise: { url: 'http://stream.radioparadise.com/mp3-128', description: 'Эклектика без рекламы' },
}

export function presetDescription(p: { url: string; description: string }, texts: Record<PresetDescKey, string>): string {
  for (const key of Object.keys(SEEDED) as PresetDescKey[]) {
    const s = SEEDED[key]
    if (p.url === s.url && p.description === s.description) return texts[key]
  }
  return p.description
}
