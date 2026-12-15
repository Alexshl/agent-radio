// The router core: a function of its input only (no database, no clock). Order of methods: explicit -> single -> llm; the caller then
// compares the confidence with the threshold (deliver or ask for a confirmation).
import type { Classifier } from './classifier'
import { parseExplicit } from './explicit'
import type { RouteInput, RouteOutput } from './types'

export const DEFAULT_THRESHOLD = 0.8
export const EXPLICIT_CONFIDENCE = 1
export const SINGLE_CONFIDENCE = 0.95

export async function route(input: RouteInput, classify?: Classifier): Promise<RouteOutput> {
  const { text, candidates } = input
  const base = { intent: 'reply' as const, text }
  if (!candidates.length) return { ...base, target: null, confidence: 0, method: 'none', reason: 'no sessions' }
  const ex = parseExplicit(text, candidates)
  if (ex)
    return {
      ...base,
      target: ex.target,
      confidence: EXPLICIT_CONFIDENCE,
      text: ex.text || text,
      method: 'explicit',
      reason: 'named in the sentence',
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
  if (!classify) return { ...base, target: null, confidence: 0, method: 'none', reason: 'no classifier' }
  try {
    const c = await classify(text, candidates)
    if (!c.target) return { ...base, target: null, confidence: 0, method: 'none', reason: c.reason || 'unclear' }
    return { ...base, target: c.target, confidence: c.confidence, text: c.text || text, method: 'llm', reason: c.reason }
  } catch (e) {
    return {
      ...base,
      target: null,
      confidence: 0,
      method: 'none',
      reason: e instanceof Error ? e.message.slice(0, 120) : 'classifier failed',
    }
  }
}

export const isConfident = (out: RouteOutput, threshold: number) => !!out.target && out.confidence >= threshold
