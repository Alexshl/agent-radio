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

// One line of the dialog with a session: what it said on air, or what the user answered to it.
export interface HistoryItem {
  from: 'session' | 'user'
  at: string
  text: string
}

export interface Candidate {
  // the addressee id (a Claude Code session id; never shown to the browser)
  id: string
  label: string
  host: string | null
  // ISO time of its last message
  lastAt: string
  // the recent dialog (its messages and the user's replies), newest first
  history: HistoryItem[]
  // its last message looks like a question and the user has not answered it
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
