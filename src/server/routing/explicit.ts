// Explicit addressing at the start of a sentence: "ответь agparts ...", "в сессию про сервер ...", "agparts, ...", "відповідай ...", "reply to ...".
import type { Candidate } from './types'

const TR: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sh',
  ъ: '',
  ы: 'i',
  ь: '',
  э: 'e',
  ю: 'u',
  я: 'a',
}

// a comparison key: lower case, no diacritics, Cyrillic transliterated, only letters and digits
export function keyOf(s: string): string {
  const base = s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  let out = ''
  for (const ch of base) out += TR[ch] ?? ch
  // kh -> h, ks/x and y/i, c/k are left to the edit distance
  return out.replace(/kh/g, 'h').replace(/[^a-z0-9]/g, '')
}

function lev(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] as number
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j] as number
      prev[j] = Math.min(tmp + 1, (prev[j - 1] as number) + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length] as number
}

// 1 = the same, 0 = nothing in common
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0
  return 1 - lev(a, b) / Math.max(a.length, b.length)
}

const VERBS = new Set(
  [
    'ответь',
    'ответить',
    'отвечай',
    'отправь',
    'передай',
    'скажи',
    'напиши',
    'відповідай',
    'відповісти',
    'відповідь',
    'відправ',
    'надішли',
    'перешли',
    'скажи',
    'напиши',
    'reply',
    'respond',
    'answer',
    'tell',
    'say',
    'send',
    'write',
  ].map((s) => s.toLowerCase()),
)
const SESSION_WORDS = new Set(['сессию', 'сессии', 'сессия', 'сесію', 'сесії', 'сесія', 'session', 'sessions', 'чат', 'chat'])
const PREPS = new Set(['в', 'во', 'у', 'на', 'до', 'для', 'to', 'in', 'into', 'for', 'at'])
const ABOUT = new Set(['про', 'о', 'об', 'по', 'about', 'on', 'called', 'named', 'з', 'с', 'with'])
const POLITE = new Set(['будь', 'ласка', 'пожалуйста', 'please', 'ну', 'так', 'okay', 'ok'])

interface Tok {
  w: string
  start: number
  end: number
}

function tokens(text: string): Tok[] {
  const out: Tok[] = []
  for (const m of text.matchAll(/[\p{L}\p{N}_-]+/gu))
    out.push({ w: m[0].toLowerCase(), start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
  return out
}

const MIN_SCORE = 0.72

// how well the words match a candidate: the whole label or any of its words
function score(phrase: string, c: Candidate): number {
  const k = keyOf(phrase)
  if (k.length < 3) return 0
  let best = similarity(k, keyOf(c.label))
  for (const word of c.label.split(/[^\p{L}\p{N}]+/u)) {
    const wk = keyOf(word)
    if (wk.length >= 3) best = Math.max(best, similarity(k, wk))
  }
  const hk = c.host ? keyOf(c.host) : ''
  if (hk.length >= 3) best = Math.max(best, similarity(k, hk) * 0.9)
  return best
}

export interface ExplicitResult {
  target: string
  text: string
  score: number
}

export function parseExplicit(text: string, candidates: Candidate[]): ExplicitResult | null {
  if (!candidates.length) return null
  const toks = tokens(text)
  let i = 0
  while (i < toks.length && POLITE.has((toks[i] as Tok).w)) i++
  let triggered = false
  const start0 = i
  if (i < toks.length && VERBS.has((toks[i] as Tok).w)) {
    triggered = true
    i++
  }
  if (i < toks.length && PREPS.has((toks[i] as Tok).w)) i++
  if (i < toks.length && SESSION_WORDS.has((toks[i] as Tok).w)) {
    triggered = true
    i++
  }
  if (i < toks.length && ABOUT.has((toks[i] as Tok).w) && (triggered || i > start0)) i++
  let best: { target: string; n: number; score: number; tie: boolean } | null = null
  for (let n = 3; n >= 1; n--) {
    if (i + n > toks.length) continue
    const group = toks.slice(i, i + n)
    const after = text.slice((group[n - 1] as Tok).end).trimStart()
    // without a trigger word the address must be followed by a comma / colon / dash
    if (!triggered && !/^[,:;—–-]/.test(after)) continue
    const phrase = group.map((g) => g.w).join('')
    const scored = candidates.map((c) => ({ id: c.id, s: score(phrase, c) })).sort((a, b) => b.s - a.s)
    const top = scored[0]
    if (!top || top.s < MIN_SCORE) continue
    const second = scored[1]
    const tie = !!second && second.s >= top.s - 0.01
    if (!best || top.s > best.score + 0.001 || (top.s >= best.score - 0.001 && n > best.n && !tie))
      best = { target: top.id, n, score: top.s, tie }
  }
  if (!best || best.tie) return null
  const last = toks[i + best.n - 1] as Tok
  const rest = text
    .slice(last.end)
    .replace(/^[\s,:;—–.!?-]+/, '')
    .trim()
  return { target: best.target, text: rest, score: best.score }
}
