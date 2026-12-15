// The router core: a function of its input only (no database, no clock). Order of methods: explicit -> single -> llm; the caller then
// compares the confidence with the threshold (deliver or ask for a confirmation).
import type { Classifier } from './classifier'
import { parseExplicit } from './explicit'
import type { RouteInput, RouteOutput } from './types'

export const DEFAULT_THRESHOLD = 0.8
export const EXPLICIT_CONFIDENCE = 1
export const SINGLE_CONFIDENCE = 0.95

// a bare or fuzzy match of a name is only a hint: it stays below any sensible threshold, so the owner confirms
export const WEAK_EXPLICIT_CONFIDENCE = 0.6

export async function route(input: RouteInput, classify?: Classifier): Promise<RouteOutput> {
  const { text, candidates } = input
  const base = { intent: 'reply' as const, text }
  if (!candidates.length) return { ...base, target: null, confidence: 0, method: 'none', reason: 'no sessions' }
  const ex = parseExplicit(text, candidates)
  if (ex?.confident) {
    return {
      ...base,
      target: ex.target,
      confidence: EXPLICIT_CONFIDENCE,
      text: ex.text || text,
      method: 'explicit',
      reason: 'named in the sentence',
    }
  }
  if (candidates.length === 1) {
    return {
      ...base,
      target: (candidates[0] as { id: string }).id,
      confidence: SINGLE_CONFIDENCE,
      method: 'single',
      reason: 'the only live session',
    }
  }
  const weak: RouteOutput | null = ex
    ? {
        ...base,
        target: ex.target,
        confidence: WEAK_EXPLICIT_CONFIDENCE,
        method: 'explicit',
        reason: 'a word of the sentence is similar to the session name',
      }
    : null
  const none = (reason: string): RouteOutput => weak ?? { ...base, target: null, confidence: 0, method: 'none', reason }
  if (!classify) return none('no classifier')
  try {
    const c = await classify(text, candidates)
    if (!c.target) return none(c.reason || 'unclear')
    return { ...base, target: c.target, confidence: c.confidence, text: c.text || text, method: 'llm', reason: c.reason }
  } catch (e) {
    // LlmError 'cap' = the daily limit of model calls is reached
    const cap = typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'cap'
    return none(cap ? 'the daily limit of model calls is reached' : e instanceof Error ? e.message.slice(0, 120) : 'classifier failed')
  }
}

export const isConfident = (out: RouteOutput, threshold: number) => !!out.target && out.confidence >= threshold
