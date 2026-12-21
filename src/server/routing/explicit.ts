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

// verbs that address an answer: "reply to X ..."
export const REPLY_VERBS = new Set(
  ['ответь', 'ответить', 'отвечай', 'відповідай', 'відповісти', 'відповідь', 'reply', 'respond', 'answer'].map((w) => w.toLowerCase()),
)
// verbs that usually start the content ("tell the server ...", "напиши тесты ..."): a name after them is only a hint, the dialog history decides
export const CONTENT_VERBS = new Set(
  ['отправь', 'передай', 'скажи', 'напиши', 'відправ', 'надішли', 'перешли', 'tell', 'say', 'send', 'write'].map((w) => w.toLowerCase()),
)
const VERBS = new Set([...REPLY_VERBS, ...CONTENT_VERBS])
export const SESSION_WORDS = new Set(['сессию', 'сессии', 'сессия', 'сесію', 'сесії', 'сесія', 'session', 'sessions', 'чат', 'chat'])
const PREPS = new Set(['в', 'во', 'у', 'на', 'до', 'для', 'to', 'in', 'into', 'for', 'at'])
const ABOUT = new Set(['про', 'о', 'об', 'по', 'about', 'on', 'called', 'named', 'з', 'с', 'with'])
const POLITE = new Set(['будь', 'ласка', 'пожалуйста', 'please', 'ну', 'так', 'okay', 'ok'])

export const ADDRESS_WORDS = new Set([...VERBS, ...SESSION_WORDS])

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
// a fuzzy match with a trigger phrase is trusted from here; below it (or without a trigger) the owner confirms
export const CONFIDENT_FUZZY = 0.9
const MIN_FUZZY_LEN = 4

// Common nouns and role words: they name a kind of session, not a project, so on their own they never address one confidently.
const GENERIC = new Set(
  [
    'тесты',
    'тести',
    'тест',
    'tests',
    'test',
    'сервер',
    'server',
    'лаунчер',
    'launcher',
    'оркестратор',
    'orchestrator',
    'разработка',
    'розробка',
    'development',
    'dev',
    'план',
    'plan',
    'дизайн',
    'design',
    'деплой',
    'deploy',
    'бэкенд',
    'бекенд',
    'backend',
    'фронтенд',
    'frontend',
    'документация',
    'документація',
    'docs',
    'ревью',
    'review',
    'агент',
    'agent',
    'проект',
    'project',
    'сайт',
    'site',
    'бот',
    'bot',
    'сессия',
    'session',
    'главная',
    'main',
    'основная',
    'worker',
    'hub',
    'клиент',
    'client',
    'приложение',
    'app',
    'api',
    'база',
    'database',
    'db',
    'аудит',
    'audit',
    'миграция',
    'migration',
    'радио',
    'радіо',
    'radio',
  ].map(keyOf),
)

const wordsOf = (label: string) =>
  label
    .split(/[^\p{L}\p{N}]+/u)
    .map(keyOf)
    .filter((k) => k.length >= 3)

interface Names {
  // the full label and its distinctive words: not generic, not shared with another candidate
  strong: string[]
  // generic or shared words, the host
  weak: string[]
}

const tokensOf = (label: string) => label.split(/\s+/).map(keyOf)

// `reply`: the sentence has an address form ("ответь ...", "в сессию ..."). Without it a label that is one common noun ("дизайн", "радио") is
// only a weak hint: the word is more likely a part of the sentence ("напиши дизайн документ").
export function namesOf(c: Candidate, all: Candidate[], reply: boolean): Names {
  const rest = all.filter((o) => o !== c)
  const others = new Set(rest.flatMap((o) => wordsOf(o.label)))
  const otherTokens = new Set(rest.flatMap((o) => tokensOf(o.label)))
  const label = keyOf(c.label)
  const strong: string[] = []
  const weak: string[] = []
  ;(GENERIC.has(label) && !reply ? weak : strong).push(label)
  for (const w of wordsOf(c.label)) (GENERIC.has(w) || others.has(w) ? weak : strong).push(w)
  // a hyphenated name spoken as one token ("my-radio") is the project name unless all its parts are generic or another label has the same token
  for (const tok of c.label.split(/\s+/)) {
    const parts = tok.split(/[-_]/).map(keyOf).filter(Boolean)
    if (parts.length > 1 && parts.some((w) => !GENERIC.has(w)) && !otherTokens.has(keyOf(tok))) strong.push(keyOf(tok))
  }
  const hk = c.host ? keyOf(c.host) : ''
  if (hk.length >= 3) weak.push(hk)
  return { strong: strong.filter((k) => k.length >= 3), weak }
}

interface Score {
  // the best similarity to any name
  s: number
  // exactly the full label or the distinctive word
  exact: boolean
  // similarity to the full label / distinctive words only (4+ letters)
  strongFuzzy: number
}

function score(phrase: string, n: Names): Score {
  const k = keyOf(phrase)
  if (k.length < 3) return { s: 0, exact: false, strongFuzzy: 0 }
  let s = 0
  let exact = false
  let strongFuzzy = 0
  const sim = (w: string) => (w.length >= MIN_FUZZY_LEN && k.length >= MIN_FUZZY_LEN ? similarity(k, w) : 0)
  for (const w of n.strong) {
    if (w === k) {
      exact = true
      s = 1
    } else {
      const v = sim(w)
      strongFuzzy = Math.max(strongFuzzy, v)
      s = Math.max(s, v)
    }
  }
  for (const w of n.weak) s = Math.max(s, w === k ? 1 : sim(w))
  return { s, exact, strongFuzzy }
}

export interface ExplicitResult {
  target: string
  // the sentence without the address phrase (equals the whole sentence when the match is not confident)
  text: string
  score: number
  // the full label or the project name (a word of the label that is not generic and not shared), exactly; or fuzzy >= 0.9 after "reply to ..." /
  // "в сессию ...": only then the address is cut and the confidence is 1. A generic or shared word (тесты, сервер) is a weak hint.
  confident: boolean
}

export function parseExplicit(text: string, candidates: Candidate[]): ExplicitResult | null {
  if (!candidates.length) return null
  const toks = tokens(text)
  let i = 0
  while (i < toks.length && POLITE.has((toks[i] as Tok).w)) i++
  let triggered = false
  let replyTrigger = false
  let contentVerb = false
  const start0 = i
  if (i < toks.length && VERBS.has((toks[i] as Tok).w)) {
    triggered = true
    if (REPLY_VERBS.has((toks[i] as Tok).w)) replyTrigger = true
    else contentVerb = true
    i++
  }
  if (i < toks.length && PREPS.has((toks[i] as Tok).w)) i++
  if (i < toks.length && SESSION_WORDS.has((toks[i] as Tok).w)) {
    triggered = true
    replyTrigger = true
    contentVerb = false
    i++
  }
  if (i < toks.length && ABOUT.has((toks[i] as Tok).w) && (triggered || i > start0)) i++
  const names = new Map(candidates.map((c) => [c.id, namesOf(c, candidates, replyTrigger)]))
  let best: { target: string; n: number; score: number; tie: boolean; exact: boolean; strongFuzzy: number } | null = null
  for (let n = 3; n >= 1; n--) {
    if (i + n > toks.length) continue
    const group = toks.slice(i, i + n)
    const after = text.slice((group[n - 1] as Tok).end).trimStart()
    // without a trigger word the address must be followed by a comma / colon / dash
    if (!triggered && !/^[,:;—–-]/.test(after)) continue
    const phrase = group.map((g) => g.w).join('')
    const scored = candidates.map((c) => ({ id: c.id, ...score(phrase, names.get(c.id) as Names) })).sort((a, b) => b.s - a.s)
    const top = scored[0]
    if (!top || top.s < MIN_SCORE) continue
    const second = scored[1]
    const tie = !!second && second.s >= top.s - 0.01
    if (!best || top.s > best.score + 0.001 || (top.s >= best.score - 0.001 && n > best.n && !tie))
      best = { target: top.id, n, score: top.s, tie, exact: top.exact, strongFuzzy: top.strongFuzzy }
  }
  if (!best || best.tie) return null
  const confident = !contentVerb && (best.exact || (replyTrigger && best.strongFuzzy >= CONFIDENT_FUZZY))
  if (!confident) return { target: best.target, text, score: best.score, confident: false }
  const last = toks[i + best.n - 1] as Tok
  const rest = text
    .slice(last.end)
    .replace(/^[\s,:;—–.!?-]+/, '')
    .trim()
  return { target: best.target, text: rest, score: best.score, confident: true }
}
