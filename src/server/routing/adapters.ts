// Channel adapters: the delivery of an intent to an address. v0.1 has only `claude` (a reply to a Claude Code session).
import { and, eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client'
import { replies } from '../db/schema'
import { emitReply } from '../replies'
import type { Address } from './types'

export interface DeliverCtx {
  db: Db
  userId: string
  replyId: string
  text: string
  address: Address
  method: string
  confidence: number
  reason: string
}

export interface ChannelAdapter {
  channel: string
  // a line for the classifier prompt about what this channel can take
  describe(): string
  // false = the reply is gone (cancelled / expired meanwhile) and is not resurrected
  deliver(ctx: DeliverCtx): boolean
}

export const claudeAdapter: ChannelAdapter = {
  channel: 'claude',
  describe: () => 'a reply to a Claude Code session',
  deliver({ db, userId, replyId, text, address, method, confidence, reason }) {
    const upd = db
      .update(replies)
      .set({
        status: 'new',
        claudeSession: address.id,
        text,
        routeMethod: method,
        routeConfidence: confidence,
        routeReason: reason,
        error: null,
      })
      .where(and(eq(replies.id, replyId), eq(replies.userId, userId), inArray(replies.status, ['draft', 'confirm'])))
      .returning()
      .get()
    if (!upd) return false
    emitReply(userId, address.id)
    return true
  },
}

const adapters = new Map<string, ChannelAdapter>([[claudeAdapter.channel, claudeAdapter]])
export const getAdapter = (channel: string) => adapters.get(channel)
export const registerAdapter = (a: ChannelAdapter) => void adapters.set(a.channel, a)
