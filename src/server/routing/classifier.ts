// LLM classifier: which session does the sentence answer. Only ids of the given candidates are accepted.
import { z } from 'zod'
import type { LlmService } from '../learn/llm'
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
    return { target: picked.id, confidence: d.confidence, reason: d.reason, text: d.text.trim() || text }
  }
}
