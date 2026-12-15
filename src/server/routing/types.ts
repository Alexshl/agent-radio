// The router contract: portable (it can move into the abyss protocol), no database inside. See "Контракт роутера" in docs/abyss-v01-plan.md.

export interface Address {
  // 'claude' in v0.1; later 'telegram' | 'calendar' | ...
  channel: string
  id: string
}

// Where the sentence came from: which client / device and how it was started.
export interface Source {
  client: string
  device?: string
  via: 'voice' | 'button'
}

export interface Candidate {
  // the addressee id (a Claude Code session id; never shown to the browser)
  id: string
  label: string
  host: string | null
  // ISO time of its last message
  lastAt: string
  // the last ~3 messages, newest first
  excerpts: string[]
  // the last message looks like a question that waits for an answer
  lastIsQuestion: boolean
}

export interface RouteInput {
  text: string
  source: Source
  candidates: Candidate[]
}

export type RouteMethod = 'explicit' | 'single' | 'llm' | 'none'

export interface RouteOutput {
  intent: 'reply' | 'command'
  // a candidate id or null (not decided)
  target: string | null
  confidence: number
  // the sentence without the address phrase
  text: string
  method: RouteMethod
  reason: string
}

// An intent for the delivery layer: what to do and to whom.
export interface Intent {
  kind: 'reply' | 'command'
  targets: Address[]
  text: string
}
