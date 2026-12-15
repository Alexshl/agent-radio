// LLM classifier: which session does the sentence answer. Only ids of the given candidates are accepted.
import { z } from 'zod'
import type { LlmService } from '../learn/llm'
import { ADDRESS_WORDS, keyOf, similarity } from './explicit'
import type { Candidate } from './types'

export const classifierSchema = z.object({
  target: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().default(''),
  text: z.string().default(''),
})

export interface Classification {
  target: string | null
  confidence: number
  reason: string
  text: string
}

export type Classifier = (text: string, candidates: Candidate[]) => Promise<Classification>

export const CLASSIFIER_SYSTEM = `You route a short spoken reply of the user to the Claude Code session it answers. The sentence comes from speech recognition: names may be distorted.
Choose ONE session from the list by recency, topic and an open question the session asked last that still has no answer; if the sentence names a session, that wins.
Answer {"target": "<id from the list or null>", "confidence": 0..1, "reason": "<one short sentence>", "text": "<the sentence without the address words, otherwise unchanged>"}.
Use null and a low confidence when it is unclear. Never invent an id.`

const ageMin = (iso: string, now: number) => Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))

export function classifierPrompt(text: string, candidates: Candidate[], now = Date.now()) {
  const list = candidates
    .map((c, i) => {
      const ex = c.excerpts.map((e) => `    - ${e.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')
      return `[c${i + 1}] label: ${c.label}${c.host ? `, host: ${c.host}` : ''}, last message ${ageMin(c.lastAt, now)} min ago, ${c.lastIsQuestion ? 'the last message is a QUESTION' : 'the last message is a statement'}\n${ex}`
    })
    .join('\n')
  return `Sessions:\n${list}\n\nUser's spoken reply: "${text.replace(/"/g, "'")}"`
}

const STOP = new Set(['в', 'у', 'до', 'для', 'про', 'to', 'in', 'for', 'about', 'the', 'сессию', 'сесію', 'session'])
const bare = (s: string) => s.replace(/^[\s,:;—–.!?"'«»-]+|[\s,:;—–.!?"'«»-]+$/g, '')

// The model's text is accepted only when it is the original with a short leading address removed (the removed words are a verb, a
// "to session" phrase or look like a session name); otherwise the transcript goes as it is.
export function safeText(original: string, proposed: string, candidates: Candidate[] = []): string {
  const o = bare(original)
  const p = bare(proposed)
  if (!p || o.length <= p.length || !o.toLowerCase().endsWith(p.toLowerCase())) return original
  const head = o.slice(0, o.length - p.length).match(/[\p{L}\p{N}_-]+/gu) ?? []
  if (!head.length || head.length > 5) return original
  const names = candidates
    .flatMap((c) => [c.label, ...c.label.split(/[^\p{L}\p{N}]+/u), ...(c.host ? [c.host] : [])])
    .map(keyOf)
    .filter((k) => k.length >= 3)
  const addressy = (w: string) => ADDRESS_WORDS.has(w.toLowerCase()) || names.some((n) => similarity(keyOf(w), n) >= 0.6)
  return head.every((w) => addressy(w) || STOP.has(w.toLowerCase())) && head.some(addressy) ? p : original
}

export function llmClassifier(llm: Pick<LlmService, 'chatJson'>): Classifier {
  return async (text, candidates) => {
    const res = await llm.chatJson(CLASSIFIER_SYSTEM, classifierPrompt(text, candidates), classifierSchema, {
      maxTokens: 400,
      timeoutMs: 20_000,
    })
    const d = res.data
    const m = /^c(\d+)$/.exec(d.target?.trim() ?? '')
    const picked = m ? candidates[Number(m[1]) - 1] : undefined
    // an invented or empty id means "no decision"
    if (!picked) return { target: null, confidence: 0, reason: d.target ? 'the model named an unknown session' : d.reason, text }
    return { target: picked.id, confidence: d.confidence, reason: d.reason, text: safeText(text, d.text, candidates) }
  }
}
