import type { Config } from './config'
import type { Db } from './db/client'
import type { EngineApi } from './engine/client'
import type { IcecastApi } from './icecast'
import { Airing } from './airing'
import { Delivery } from './delivery'
import { DeviceHub } from './devices'
import { ListenerTracker } from './listeners'
import { Library } from './library'
import { LrcLibClient } from './learn/lrclib'
import { LlmService } from './learn/llm'
import { SongPreparer } from './learn/prepare'
import { ConcurrencyGate, RateLimiter } from './lib/rate-limit'
import { SecretStore, getAppSecret } from './lib/secrets'
import { SayQueue, UserLock } from './lib/user-lock'
import { type Resolver, type Transport, defaultResolver, nodeTransport } from './lib/safe-fetch'
import { type PresetProbe, ffmpegProbe } from './presets-health'
import { FfmpegMedia, type MediaTools } from './media'
import { type Stt, createStt } from './stt'
import { TtsRegistry, type TtsService } from './tts'

// What the request handlers work with. The first six are required; the rest has defaults (see withDefaults) and is passed in tests.
export interface Deps {
  db: Db
  config: Config
  engine: EngineApi
  icecast: IcecastApi
  tts: Pick<TtsService, 'makeClip'> & Partial<Pick<TtsService, 'synthesize'>>
  limiter: RateLimiter
  authLimiter?: RateLimiter
  // sign-in limits besides authLimiter (IP + email): per address (an IPv6 /64 counts as one) and per email across addresses
  loginIpLimiter?: RateLimiter
  loginEmailLimiter?: RateLimiter
  // wrong-password attempts when changing the password, per user
  passwordLimiter?: RateLimiter
  // password hash checks running at once (sign-in, password change)
  passwordGate?: ConcurrencyGate
  media?: MediaTools
  library?: Library
  registry?: TtsRegistry
  airing?: Airing
  fetchImpl?: typeof fetch
  // SSRF-safe fetching of user-provided stream URLs (injectable for tests)
  resolver?: Resolver
  transport?: Transport
  // 10 stream-address checks per minute per user
  checkLimiter?: RateLimiter
  // 30 control-token requests ("Быстрые команды") per minute per token
  controlLimiter?: RateLimiter
  // replays from the history and voice replies, per user (REPLAY_RATE_PER_MIN / REPLY_RATE_PER_MIN, 20 each)
  replayLimiter?: RateLimiter
  replyLimiter?: RateLimiter
  // one audio file (play) / replay in flight per user
  userLock?: UserLock
  // one library upload in flight per user (never blocks speech)
  uploadLock?: UserLock
  // spoken messages of a user wait for each other in arrival order
  sayQueue?: SayQueue
  // recent-listener grace (lastListenerSeenAt) and the confirmation of what was pushed to the engine
  listeners?: ListenerTracker
  // two-channel mode: devices that play the music themselves and fetch voice messages by a long poll
  devices?: DeviceHub
  delivery?: Delivery
  // learn mode: the AI model and the lyrics / notes preparation
  llm?: LlmService
  learnPrep?: SongPreparer
  // preset station health check (ffmpeg; injectable for tests)
  presetProbe?: PresetProbe
  // speech-to-text for voice replies (whisper server; injectable for tests)
  stt?: Stt
}

export type FullDeps = Required<Deps>

export function withDefaults(d: Deps): FullDeps {
  const airing = d.airing ?? new Airing()
  const devices = d.devices ?? new DeviceHub(d.db)
  const listeners = d.listeners ?? new ListenerTracker(d.db, d.icecast, undefined, undefined, d.engine, devices)
  const secrets = new SecretStore(d.db, () => getAppSecret(d.config))
  const llm = d.llm ?? new LlmService(d.db, d.config, secrets, d.fetchImpl)
  return {
    ...d,
    llm,
    learnPrep: d.learnPrep ?? new SongPreparer(d.db, llm, new LrcLibClient(d.fetchImpl)),
    // 10 login attempts per IP + email per 15 minutes
    authLimiter: d.authLimiter ?? new RateLimiter(10, 15 * 60_000),
    // 60 per IP (a household behind one address), 100 per email across all addresses: ten times the pair limit, so a stranger needs
    // many addresses to lock an owner out, and one address alone never can (it is cut at 60 first)
    loginIpLimiter: d.loginIpLimiter ?? new RateLimiter(60, 15 * 60_000),
    loginEmailLimiter: d.loginEmailLimiter ?? new RateLimiter(100, 15 * 60_000),
    passwordLimiter: d.passwordLimiter ?? new RateLimiter(10, 15 * 60_000),
    passwordGate: d.passwordGate ?? new ConcurrencyGate(4, 8),
    media: d.media ?? new FfmpegMedia(d.config.ffmpegBin, d.config.ffprobeBin),
    library: d.library ?? new Library(d.db, d.config),
    registry: d.registry ?? new TtsRegistry(d.db, d.config, secrets, d.fetchImpl),
    airing,
    listeners,
    devices,
    delivery: d.delivery ?? new Delivery({ db: d.db, config: d.config, engine: d.engine, icecast: d.icecast, listeners, airing, devices }),
    fetchImpl: d.fetchImpl ?? fetch,
    resolver: d.resolver ?? defaultResolver,
    transport: d.transport ?? nodeTransport,
    checkLimiter: d.checkLimiter ?? new RateLimiter(10),
    controlLimiter: d.controlLimiter ?? new RateLimiter(30),
    replayLimiter: d.replayLimiter ?? new RateLimiter(d.config.replayRatePerMin),
    replyLimiter: d.replyLimiter ?? new RateLimiter(d.config.replyRatePerMin),
    userLock: d.userLock ?? new UserLock(),
    uploadLock: d.uploadLock ?? new UserLock(),
    sayQueue: d.sayQueue ?? new SayQueue(),
    presetProbe: d.presetProbe ?? ffmpegProbe(d.config.ffmpegBin, undefined, { resolver: d.resolver, transport: d.transport }),
    stt: d.stt ?? createStt(d.config, d.fetchImpl),
  }
}
