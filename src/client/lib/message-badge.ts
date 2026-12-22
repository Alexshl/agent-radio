export type BadgeKey = 'waiting' | 'queued' | 'aired' | 'failed' | 'skipped' | 'audioSkipped'

// the badge of a message in the lists: its text key and tone (statuses of the messages table: waiting, queued, onair, playing, aired, skipped, failed)
export function messageBadge(m: { status: string; type: string }): { key: BadgeKey; tone: '' | 't-success' | 't-danger' } {
  if (m.status === 'waiting') return { key: 'waiting', tone: '' }
  if (m.status === 'queued') return { key: 'queued', tone: '' }
  if (m.status === 'aired' || m.status === 'onair' || m.status === 'playing') return { key: 'aired', tone: 't-success' }
  if (m.status === 'failed') return { key: 'failed', tone: 't-danger' }
  return { key: m.type === 'audio' ? 'audioSkipped' : 'skipped', tone: '' }
}
