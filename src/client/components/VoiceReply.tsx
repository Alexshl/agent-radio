import { useQuery } from '@tanstack/react-query'
import { Mic, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, del, get, patch, post } from '../api/client'
import { errorText, S } from '../i18n'
import { fmtTime } from '../lib/format'
import { createRecordingPause, fmtTimer, MAX_REPLY_SEC, pickMime, replyExt } from '../lib/voice-reply'
import { usePlayer } from './Player'
import { useErrorToast } from './ui'

interface ReplyView {
  id: string
  status: string
  text: string | null
  error: string | null
  deliveredAt: string | null
}

interface Alternative {
  key: string
  label: string
  host: string | null
}

interface RoutedAnswer {
  id?: string
  status?: string
  text?: string | null
  error?: string | null
  message?: string
  target?: string | null
  targetKey?: string | null
  alternatives?: Alternative[]
}

type Phase =
  | { k: 'idle' }
  | { k: 'denied' }
  | { k: 'recording' }
  | { k: 'transcribing' }
  | { k: 'draft'; id: string; text: string }
  | { k: 'waiting'; id: string; text: string }
  | { k: 'delivered'; text: string; at: string | null }
  | { k: 'sent'; target: string }
  | {
      k: 'confirm'
      id: string
      text: string
      target: string | null
      targetKey: string | null
      alternatives: Alternative[]
      listOpen: boolean
    }
  // final: recording again would not help (there is no session to answer)
  | { k: 'failed'; id: string | null; error: string; final?: boolean }

const BARS = 18
const R = S.remote.reply

function vibrate(ms: number) {
  try {
    navigator.vibrate?.(ms)
  } catch {
    // not supported
  }
}

function beep(ctx: AudioContext | null, freq: number) {
  if (!ctx) return
  try {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = freq
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.12)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.13)
  } catch {
    // no sound is not a failure
  }
}

// One message's "reply by voice" block. `activeId` is shared by the list: while another message has a recording or a draft, this button is off.
// Without `messageId` it is the single "Reply" button: the server picks the session (or asks for a confirmation).
export function VoiceReply({
  messageId: forMessage,
  activeId,
  setActiveId,
}: {
  messageId?: string
  activeId: string | null
  setActiveId: (id: string | null) => void
}) {
  const messageId = forMessage ?? 'route'
  const routed = forMessage === undefined
  const fail = useErrorToast()
  const player = usePlayer()
  const playerRef = useRef(player)
  playerRef.current = player
  const radioPause = useRef(createRecordingPause(() => playerRef.current))
  const [phase, setPhase] = useState<Phase>({ k: 'idle' })
  const [elapsed, setElapsed] = useState(0)
  const [levels, setLevels] = useState<number[]>(() => Array(BARS).fill(4))
  const run = useRef(0) // bumped by every start / cancel: an answer of an older run is ignored
  const abort = useRef<AbortController | null>(null)
  const rec = useRef<{ recorder: MediaRecorder; stream: MediaStream; ctx: AudioContext; timers: number[]; cancelled: boolean } | null>(null)

  const busy = phase.k === 'recording' || phase.k === 'transcribing' || phase.k === 'draft' || phase.k === 'confirm' || phase.k === 'failed'
  useEffect(() => {
    if (busy) setActiveId(messageId)
    else if (activeId === messageId) setActiveId(null)
  }, [busy, messageId, activeId, setActiveId])
  // unmounted (page left, message gone from the list): the other messages must not stay blocked by this one
  // (while this one is busy the other buttons are off, so the id is ours to release)
  const busyRef = useRef(busy)
  busyRef.current = busy
  useEffect(
    () => () => {
      if (busyRef.current) setActiveId(null)
    },
    [setActiveId],
  )

  const release = useCallback(() => {
    const r = rec.current
    if (!r) return
    rec.current = null
    radioPause.current.resume()
    for (const t of r.timers) clearInterval(t)
    for (const t of r.stream.getTracks()) t.stop()
    setTimeout(() => void r.ctx.close().catch(() => {}), 300)
  }, [])

  // leaving the page: stop recording, drop the upload
  useEffect(
    () => () => {
      run.current++
      abort.current?.abort()
      const r = rec.current
      if (r) {
        r.cancelled = true
        if (r.recorder.state !== 'inactive') r.recorder.stop()
        release()
      }
    },
    [release],
  )

  // (the stored error is a technical English text for the log, the user sees the translated one)
  const fromAnswer = (a: { id: string; status: string; text: string | null }): Phase =>
    a.status === 'draft' ? { k: 'draft', id: a.id, text: a.text ?? '' } : { k: 'failed', id: a.id, error: R.sttError }

  // the answer of a routed reply (upload or retry): sent, a confirmation / pick panel, or an error
  function applyAnswer(json: RoutedAnswer & { id: string; status: string }) {
    if (routed && json.status === 'cancelled') {
      setPhase({ k: 'idle' })
      return
    }
    if (routed && json.status === 'new') {
      setPhase({ k: 'sent', target: json.target ?? '' })
      return
    }
    if (routed && (json.status === 'confirm' || (json.status === 'draft' && json.alternatives?.length))) {
      setPhase({
        k: 'confirm',
        id: json.id,
        text: json.text ?? '',
        target: json.target ?? null,
        targetKey: json.targetKey ?? null,
        alternatives: json.alternatives ?? [],
        listOpen: !json.target,
      })
      return
    }
    if (routed && json.status === 'draft') {
      // no sessions to answer: nothing to send to
      void discard(json.id)
      setPhase({ k: 'failed', id: null, error: R.noSessions, final: true })
      return
    }
    setPhase(fromAnswer({ id: json.id, status: json.status, text: json.text ?? null }))
  }

  async function upload(blob: Blob, mime: string, my: number) {
    const ctl = new AbortController()
    abort.current = ctl
    setPhase({ k: 'transcribing' })
    try {
      const form = new FormData()
      form.append('audio', blob, `reply${replyExt(mime)}`)
      const res = await fetch(routed ? '/api/app/replies' : `/api/app/messages/${messageId}/reply`, {
        method: 'POST',
        body: form,
        credentials: 'same-origin',
        signal: ctl.signal,
      })
      const json = (await res.json().catch(() => ({}))) as RoutedAnswer
      if (my !== run.current) return
      if (!res.ok || !json.id || !json.status) {
        setPhase({ k: 'failed', id: null, error: errorText(json.error ?? 'error', json.message) })
        return
      }
      applyAnswer({ ...json, id: json.id, status: json.status })
    } catch {
      if (my === run.current) setPhase({ k: 'failed', id: null, error: S.common.error })
    }
  }

  async function start() {
    const my = ++run.current
    abort.current?.abort()
    // created inside the tap: the browser lets it make sound (and the meter works) after the permission prompt
    let ctx: AudioContext
    try {
      ctx = new AudioContext()
    } catch {
      setPhase({ k: 'denied' })
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      void ctx.close().catch(() => {})
      if (my === run.current) setPhase({ k: 'denied' })
      return
    }
    if (my !== run.current) {
      for (const t of stream.getTracks()) t.stop()
      void ctx.close().catch(() => {})
      return
    }
    const mime = pickMime((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t))
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
    } catch {
      for (const t of stream.getTracks()) t.stop()
      void ctx.close().catch(() => {})
      setPhase({ k: 'denied' })
      return
    }
    const chunks: Blob[] = []
    const state = { recorder, stream, ctx, timers: [] as number[], cancelled: false }
    rec.current = state
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    recorder.onstop = () => {
      release()
      if (state.cancelled || my !== run.current) return
      const type = recorder.mimeType || mime || 'audio/webm'
      void upload(new Blob(chunks, { type }), type, my)
    }
    // the level meter: the loudness of a few frequency bands
    try {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 64
      ctx.createMediaStreamSource(stream).connect(analyser)
      const data = new Uint8Array(analyser.frequencyBinCount)
      state.timers.push(
        window.setInterval(() => {
          analyser.getByteFrequencyData(data)
          setLevels(Array.from({ length: BARS }, (_, i) => 4 + Math.round(((data[i % data.length] ?? 0) / 255) * 18)))
        }, 90),
      )
    } catch {
      // no meter, the recording still works
    }
    const t0 = Date.now()
    setElapsed(0)
    state.timers.push(
      window.setInterval(() => {
        const s = (Date.now() - t0) / 1000
        setElapsed(s)
        if (s >= MAX_REPLY_SEC) stop()
      }, 250),
    )
    radioPause.current.pause()
    beep(ctx, 880)
    vibrate(30)
    recorder.start()
    setPhase({ k: 'recording' })
  }

  function stop() {
    const r = rec.current
    if (!r || r.recorder.state === 'inactive') return
    r.recorder.stop()
    beep(r.ctx, 520)
    vibrate(30)
  }

  function cancelRecording() {
    run.current++
    abort.current?.abort()
    const r = rec.current
    if (r) {
      r.cancelled = true
      if (r.recorder.state !== 'inactive') r.recorder.stop()
      release()
    }
    setPhase({ k: 'idle' })
  }

  const discard = (id: string) => del(`/app/replies/${id}`).catch(() => {})

  async function retry(id: string) {
    const my = ++run.current
    setPhase({ k: 'transcribing' })
    try {
      const a = await post<RoutedAnswer & { id: string; status: string }>(`/app/replies/${id}/retry`)
      if (my === run.current) applyAnswer(a)
    } catch (e) {
      if (my !== run.current) return
      setPhase({ k: 'failed', id, error: e instanceof ApiError ? errorText(e.code, e.message) : S.common.error })
    }
  }

  async function send(id: string, text: string) {
    try {
      await post(`/app/replies/${id}/send`, { text })
      setPhase({ k: 'waiting', id, text })
    } catch (e) {
      fail(e)
    }
  }

  async function confirm(id: string, targetKey?: string) {
    try {
      const a = await post<{ target: string }>(`/app/replies/${id}/confirm`, targetKey ? { target: targetKey } : {})
      setPhase({ k: 'sent', target: a.target })
    } catch (e) {
      fail(e)
    }
  }

  // the "sent" note goes away by itself
  const sentShown = phase.k === 'sent'
  useEffect(() => {
    if (!sentShown) return
    const t = setTimeout(() => setPhase({ k: 'idle' }), 8000)
    return () => clearTimeout(t)
  }, [sentShown])

  async function withdraw(id: string) {
    try {
      await del(`/app/replies/${id}`)
    } catch (e) {
      // taken by the session a moment ago: the poll shows it as delivered
      fail(e)
      return
    }
    setPhase({ k: 'idle' })
  }

  async function rerecord(id: string | null) {
    if (id) void discard(id)
    await start()
  }

  // 'new' reply: PATCH on leaving the field, poll until the session takes it
  const waitingId = phase.k === 'waiting' ? phase.id : null
  const poll = useQuery({
    queryKey: ['replies', messageId],
    queryFn: () => get<{ replies: ReplyView[] }>(`/app/messages/${messageId}/replies`),
    enabled: waitingId !== null,
    refetchInterval: 5000,
  })
  useEffect(() => {
    if (!waitingId) return
    const row = poll.data?.replies.find((x) => x.id === waitingId)
    if (!row) return
    if (row.status === 'delivered') setPhase({ k: 'delivered', text: row.text ?? '', at: row.deliveredAt })
    else if (row.status === 'cancelled' || row.status === 'expired') setPhase({ k: 'idle' })
  }, [poll.data, waitingId])

  const saveEdit = async (id: string, text: string) => {
    if (!text.trim()) return
    try {
      await patch(`/app/replies/${id}`, { text })
    } catch (e) {
      // the edited text stays in the field; a reply taken by the session meanwhile (409) shows up as delivered after the refetch
      fail(e)
      void poll.refetch()
    }
  }

  const otherActive = activeId !== null && activeId !== messageId

  if (phase.k === 'idle')
    return (
      <div className="vr">
        <button type="button" className="btn soft vr-btn vr-full" disabled={otherActive} onClick={() => void start()}>
          <Mic size={20} aria-hidden="true" />
          {routed ? R.replyAny : R.reply}
        </button>
      </div>
    )

  return (
    <div className="vr">
      {phase.k === 'denied' && (
        <div className="vr-panel" role="alert">
          <span className="vr-badge err">{R.micDenied}</span>
          <div className="vr-acts">
            <button type="button" className="btn primary vr-btn" onClick={() => void start()}>
              <Mic size={20} aria-hidden="true" />
              {R.retry}
            </button>
            <button type="button" className="btn ghost vr-btn" onClick={() => setPhase({ k: 'idle' })}>
              {R.cancel}
            </button>
          </div>
        </div>
      )}

      {phase.k === 'recording' && (
        <fieldset className="vr-panel rec" aria-label={R.recAria}>
          <div className="vr-recrow">
            <button type="button" className="vr-stop" aria-label={R.stopAria} onClick={stop}>
              <i />
            </button>
            <div className="vr-grow">
              <div className="vr-timer tnum">
                {fmtTimer(elapsed)} <span>/ {fmtTimer(MAX_REPLY_SEC)}</span>
              </div>
              <div className="vr-lvl" aria-hidden="true">
                {levels.map((h, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed bars
                  <b key={i} style={{ height: h }} />
                ))}
              </div>
            </div>
          </div>
          <div className="muted vr-hint">
            {R.recording} · {R.limit}
          </div>
          <button type="button" className="btn ghost vr-btn vr-full" onClick={cancelRecording}>
            {R.cancel}
          </button>
        </fieldset>
      )}

      {phase.k === 'transcribing' && (
        <div className="vr-panel" role="status" aria-live="polite">
          <div className="vr-state">
            <span className="spinner" aria-hidden="true" />
            {R.transcribing}
          </div>
          <button type="button" className="btn ghost vr-btn vr-full" onClick={cancelRecording}>
            {R.cancel}
          </button>
        </div>
      )}

      {phase.k === 'sent' && (
        <div className="vr-panel">
          <span className="vr-badge ok" role="status">
            {R.sentTo(phase.target)}
          </span>
          <button type="button" className="btn ghost vr-btn vr-full" onClick={() => setPhase({ k: 'idle' })}>
            {R.close}
          </button>
        </div>
      )}

      {phase.k === 'confirm' && (
        <fieldset className="vr-panel" aria-label={R.confirmAria}>
          <div className="vr-quote">{phase.text}</div>
          {phase.target && !phase.listOpen ? (
            <>
              <div className="vr-state">{R.confirmQ(phase.target)}</div>
              <button type="button" className="btn primary vr-btn vr-full" onClick={() => void confirm(phase.id)}>
                {R.yes}
              </button>
              <button type="button" className="btn vr-btn vr-full" onClick={() => setPhase({ ...phase, listOpen: true })}>
                {R.otherSession}
              </button>
            </>
          ) : (
            <>
              <div className="vr-state">{R.pickSession}</div>
              {phase.alternatives.map((a) => (
                <button key={a.key} type="button" className="btn vr-btn vr-full" onClick={() => void confirm(phase.id, a.key)}>
                  {a.host ? `${a.label} · ${a.host}` : a.label}
                </button>
              ))}
            </>
          )}
          <button
            type="button"
            className="btn ghost vr-btn vr-full"
            onClick={() => {
              void discard(phase.id)
              setPhase({ k: 'idle' })
            }}
          >
            {R.cancel}
          </button>
        </fieldset>
      )}

      {phase.k === 'draft' && (
        <div className="vr-panel">
          <textarea
            className="vr-text"
            aria-label={R.textAria}
            value={phase.text}
            onChange={(e) => setPhase({ k: 'draft', id: phase.id, text: e.target.value })}
          />
          <div className="muted vr-hint">{R.draftHint}</div>
          <button
            type="button"
            className="btn primary vr-btn vr-full"
            disabled={!phase.text.trim()}
            onClick={() => void send(phase.id, phase.text)}
          >
            {R.send}
          </button>
          <div className="vr-acts">
            <button type="button" className="btn vr-btn" onClick={() => void rerecord(phase.id)}>
              <Mic size={20} aria-hidden="true" />
              {R.rerecord}
            </button>
            <button type="button" className="btn ghost vr-btn" onClick={() => void withdraw(phase.id)}>
              {R.dontSend}
            </button>
          </div>
        </div>
      )}

      {phase.k === 'waiting' && (
        <div className="vr-panel">
          <span className="vr-badge wait" role="status">
            {R.waiting}
          </span>
          <textarea
            className="vr-text"
            aria-label={R.textAria}
            value={phase.text}
            onChange={(e) => setPhase({ k: 'waiting', id: phase.id, text: e.target.value })}
            onBlur={() => void saveEdit(phase.id, phase.text)}
          />
          <div className="muted vr-hint">{R.waitHint}</div>
          <div className="vr-acts">
            <button type="button" className="btn vr-btn" onClick={() => void rerecord(phase.id)}>
              <Mic size={20} aria-hidden="true" />
              {R.rerecord}
            </button>
            <button type="button" className="btn danger vr-btn" onClick={() => void withdraw(phase.id)}>
              {R.dontSend}
            </button>
          </div>
        </div>
      )}

      {phase.k === 'delivered' && (
        <div className="vr-panel">
          <span className="vr-badge ok" role="status">
            {R.delivered(phase.at ? fmtTime(phase.at) : '')}
          </span>
          <div className="vr-quote">{phase.text}</div>
        </div>
      )}

      {phase.k === 'failed' && (
        <div className="vr-panel" role="alert">
          <span className="vr-badge err">{phase.error || R.sttError}</span>
          {phase.id && <div className="muted vr-hint">{R.sttErrorHint}</div>}
          <div className="vr-acts">
            {phase.id && (
              <button type="button" className="btn primary vr-btn" onClick={() => void retry(phase.id as string)}>
                <RotateCcw size={20} aria-hidden="true" />
                {R.retry}
              </button>
            )}
            {!phase.final && (
              <button type="button" className="btn vr-btn" onClick={() => void rerecord(phase.id)}>
                <Mic size={20} aria-hidden="true" />
                {R.rerecord}
              </button>
            )}
          </div>
          <button
            type="button"
            className="btn ghost vr-btn vr-full"
            onClick={() => {
              if (phase.id) void discard(phase.id)
              setPhase({ k: 'idle' })
            }}
          >
            {phase.final ? R.close : R.cancel}
          </button>
        </div>
      )}
    </div>
  )
}
