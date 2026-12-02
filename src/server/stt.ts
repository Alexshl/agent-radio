// Speech-to-text for voice replies: audio from the browser (webm/opus, mp4/aac, wav) -> 16 kHz mono wav (ffmpeg) -> whisper.cpp server.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config } from './config'
import { FFMPEG_TIMEOUT_MS, run } from './media'

export const STT_TIMEOUT_MS = 60_000
// what a browser recorder produces (MediaRecorder: webm/opus, Safari: mp4/aac) plus wav / ogg; nothing else is decoded
const STT_INPUT_FORMATS = 'matroska,webm,mov,mp4,m4a,wav,ogg,mp3,aac'

export interface Stt {
  available: boolean
  transcribe(file: string): Promise<string>
}

export function createStt(
  config: Pick<Config, 'sttUrl' | 'sttToken' | 'ffmpegBin'>,
  fetchImpl: typeof fetch = fetch,
  convert: (input: string, out: string) => Promise<void> = (input, out) =>
    run(
      config.ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        STT_INPUT_FORMATS,
        '-i',
        input,
        '-vn',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        // a reply is at most about two minutes
        '-t',
        '120',
        out,
      ],
      FFMPEG_TIMEOUT_MS,
    ).then(() => {}),
): Stt {
  const url = config.sttUrl
  return {
    available: !!url,
    async transcribe(file) {
      if (!url) throw new Error('stt_unavailable')
      const dir = mkdtempSync(join(tmpdir(), 'ar-stt-'))
      try {
        const wav = join(dir, 'in.wav')
        await convert(file, wav)
        const form = new FormData()
        form.append('file', new Blob([readFileSync(wav)], { type: 'audio/wav' }), 'in.wav')
        form.append('response_format', 'json')
        form.append('temperature', '0')
        const res = await fetchImpl(`${url}/inference`, {
          method: 'POST',
          body: form,
          headers: config.sttToken ? { Authorization: `Bearer ${config.sttToken}` } : undefined,
          signal: AbortSignal.timeout(STT_TIMEOUT_MS),
        })
        if (!res.ok) throw new Error(`stt server answered ${res.status}`)
        const j = (await res.json()) as { text?: unknown }
        if (typeof j.text !== 'string') throw new Error('stt server sent no text')
        return j.text.trim()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
