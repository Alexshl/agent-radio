// Pure helpers of the voice reply recorder (the component is components/VoiceReply.tsx).

export const MAX_REPLY_SEC = 120

// Recorder formats in the order of preference: Chrome/Firefox record webm/opus, Safari only mp4.
const MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']

export function pickMime(isSupported: (t: string) => boolean): string | null {
  return MIMES.find((t) => isSupported(t)) ?? null
}

// the upload's file extension (the server picks the converter by it)
export function replyExt(mime: string): string {
  const m = mime.toLowerCase()
  if (m.includes('mp4') || m.includes('aac')) return '.mp4'
  if (m.includes('ogg')) return '.ogg'
  return '.webm'
}

// 0:07, 1:05, 2:00
export function fmtTimer(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
