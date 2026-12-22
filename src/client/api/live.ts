import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { LiveConnection } from '../lib/live-connection'
import { useMe } from './hooks'

// the query keys that each server event (src/server/live.ts) makes stale
const KEYS: Record<string, string[]> = {
  messages: ['history', 'radio'],
  station: ['radio', 'live', 'learn-now'],
  learn: ['learn-now', 'learn-archive', 'learn-song', 'radio', 'admin-learn-songs', 'admin-learn-progress'],
  live: ['live', 'learn-now'],
}

// Live updates over Server-Sent Events (GET /api/app/events), mounted once for the signed-in user. The events are only hints: the matching
// queries are refetched. After a break everything is refetched once (events may have been missed). EventSource reconnects by itself, except
// after an error status (a 502 while the app restarts): LiveConnection then makes a new one with a growing pause. A closed connection also
// refetches `me`: when the session is gone (401) the user is signed out, this hook is cleaned up and no more attempts are made.
export function useLiveEvents() {
  const qc = useQueryClient()
  const { data: me } = useMe()
  const signedIn = !!me
  useEffect(() => {
    if (!signedIn || typeof EventSource === 'undefined') return
    const invalidate = (topics: string[]) => {
      for (const key of new Set(topics.flatMap((t) => KEYS[t] ?? []))) qc.invalidateQueries({ queryKey: [key] })
    }
    const conn = new LiveConnection(
      () => new EventSource('/api/app/events'),
      Object.keys(KEYS),
      (topic) => invalidate([topic]),
      () => invalidate(Object.keys(KEYS)),
      () => void qc.invalidateQueries({ queryKey: ['me'] }),
    )
    conn.start()
    return () => conn.stop()
  }, [signedIn, qc])
}
