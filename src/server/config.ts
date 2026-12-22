// ---- Fixed periods and addresses: the one place to change them (no env variables: an operator has no reason to tune these) ----
export const DAY_MS = 24 * 60 * 60 * 1000
export const RETENTION = {
  // messages (and routed replies with their journal) are deleted after this
  messagesMs: 30 * DAY_MS,
  // the audio file of a clip or an uploaded song is deleted after this; the message stays and loses its clip
  clipsMs: 7 * DAY_MS,
  // a sign-in session lasts this long
  sessionsMs: 30 * DAY_MS,
  // an invite or reset link is removed this long after it expired
  expiredInvitesMs: 7 * DAY_MS,
  // the stored audio of a voice reply is deleted after this
  replyAudioMs: 7 * DAY_MS,
  // a file nothing points at (a crashed upload) is removed when it is older than this
  orphanFilesMs: DAY_MS,
  // a song with no lyrics found is looked up again after this
  lyricsNotFoundRetryMs: 30 * DAY_MS,
} as const
// where lyrics come from (learn mode)
export const LRCLIB_URL = 'https://lrclib.net/api'

export interface Config {
  port: number
  dataDir: string
  dbPath: string
  sharedDir: string
  musicDir: string
  // where the engine (liquidsoap) sees the same volumes
  engineSharedDir: string
  engineMusicDir: string
  piperModelsDir: string
  piperBin: string
  icecastUrl: string
  // icecast admin login (listclients: the watchdog's monitor connections are not counted as listeners); null = they are counted
  icecastAdmin: { user: string; password: string } | null
  engineUrl: string
  adminEmail: string | null
  ttsVoice: string | null
  ttsLang: string
  // the tts-local sidecar (local neural voices); null = not used
  ttsLocalUrl: string | null
  // a GPU voice server on another machine (same API as tts-local, Bearer token); null = not used
  ttsRemoteUrl: string | null
  ttsRemoteToken: string | null
  // whisper.cpp server for voice replies to a Claude Code session; null = the feature is off
  sttUrl: string | null
  sttToken: string | null
  // learn mode: the default OpenAI-compatible server (llama.cpp on the host) used while the admin has not chosen another provider
  learnLlmUrl: string
  publicUrl: string
  sayRatePerMin: number
  // per user and minute: replays from the history, and voice replies to the agent
  replayRatePerMin: number
  replyRatePerMin: number
  // /api/say answers 202 "queued" when the speech is not ready after this long
  sayWaitMs: number
  maxClipAgeMs: number
  messageRetentionMs: number
  // AES key material for the stored provider keys; null = generate one into <dataDir>/app-secret (see lib/secrets.ts)
  appSecret: string | null
  // built React app (vite) and the files served as /client/* (install.sh, skill)
  webDir: string
  clientFilesDir: string
  sessionTtlMs: number
  // tail of PUBLIC_URL decides the Secure flag of the session cookie
  cookieSecure: boolean
  ffmpegBin: string
  ffprobeBin: string
  adminPassword: string | null
  // internal-only listener the engine pulls relayed streams from (never published), and the host name the engine reaches it under
  relayPort: number
  relayHost: string
  // believe CF-Connecting-IP / X-Forwarded-For (only behind a tunnel or reverse proxy)
  trustProxy: boolean
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8790)
  const dataDir = env.DATA_DIR ?? './data'
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, '')
  return {
    port,
    dataDir,
    dbPath: env.DB_PATH ?? `${dataDir}/radio.db`,
    sharedDir: env.SHARED_DIR ?? `${dataDir}/shared`,
    musicDir: env.MUSIC_DIR ?? './music',
    engineSharedDir: env.ENGINE_SHARED_DIR ?? '/shared',
    engineMusicDir: env.ENGINE_MUSIC_DIR ?? '/music',
    piperModelsDir: env.PIPER_MODELS_DIR ?? `${dataDir}/piper`,
    piperBin: env.PIPER_BIN ?? 'piper',
    icecastUrl: (env.ICECAST_URL ?? 'http://localhost:8000').replace(/\/+$/, ''),
    icecastAdmin: env.ICECAST_ADMIN_PASSWORD ? { user: env.ICECAST_ADMIN_USER ?? 'admin', password: env.ICECAST_ADMIN_PASSWORD } : null,
    engineUrl: (env.ENGINE_URL ?? 'http://localhost:8080').replace(/\/+$/, ''),
    adminEmail: env.ADMIN_EMAIL?.trim() || null,
    ttsVoice: env.TTS_VOICE?.trim() || null,
    ttsLang: env.TTS_LANG ?? 'uk',
    ttsLocalUrl: env.TTS_LOCAL_URL?.trim().replace(/\/+$/, '') || null,
    ttsRemoteUrl: env.TTS_REMOTE_URL?.trim().replace(/\/+$/, '') || null,
    ttsRemoteToken: env.TTS_REMOTE_TOKEN?.trim() || null,
    sttUrl: env.STT_URL?.trim().replace(/\/+$/, '') || null,
    sttToken: env.STT_TOKEN?.trim() || null,
    learnLlmUrl: (env.LEARN_LLM_URL?.trim() || 'http://host.docker.internal:8091/v1').replace(/\/+$/, ''),
    publicUrl,
    sayRatePerMin: Number(env.SAY_RATE_PER_MIN ?? 10),
    replayRatePerMin: Number(env.REPLAY_RATE_PER_MIN ?? 20),
    replyRatePerMin: Number(env.REPLY_RATE_PER_MIN ?? 20),
    sayWaitMs: Number(env.SAY_SYNC_WAIT_MS ?? 15_000),
    maxClipAgeMs: RETENTION.clipsMs,
    messageRetentionMs: RETENTION.messagesMs,
    appSecret: env.APP_SECRET?.trim() || null,
    webDir: env.WEB_DIR ?? './dist/client',
    clientFilesDir: env.CLIENT_FILES_DIR ?? './client',
    sessionTtlMs: RETENTION.sessionsMs,
    cookieSecure: publicUrl.startsWith('https://'),
    ffmpegBin: env.FFMPEG_BIN ?? 'ffmpeg',
    ffprobeBin: env.FFPROBE_BIN ?? 'ffprobe',
    adminPassword: env.ADMIN_PASSWORD || null,
    relayPort: Number(env.RELAY_PORT ?? 8792),
    relayHost: env.RELAY_HOST ?? 'app',
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
  }
}

// Generated speech clips and converted uploads live in <shared>/clips: the app writes them, the engine plays them (it sees the volume under its own path)
export const clipsDir = (config: Pick<Config, 'sharedDir'>) => `${config.sharedDir}/clips`
export const engineClipPath = (config: Pick<Config, 'engineSharedDir'>, file: string) => `${config.engineSharedDir}/clips/${file}`
