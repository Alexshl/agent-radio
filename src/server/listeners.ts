// "Recent listener" grace. Players drop for a few seconds when the stream path restarts; during that window an agent must still
// count the radio as listened to, and a message must be held, not skipped. lastListenerSeenAt is kept in the db (survives an app restart).
import { eq } from 'drizzle-orm'
import type { Db } from './db/client'
import { stations } from './db/schema'
import type { DeviceHub } from './devices'
import type { EngineApi } from './engine/client'
import type { IcecastApi } from './icecast'
import { emitLive } from './live'

export const LISTENER_GRACE_MS = 180_000

export interface ListenerState {
  // somebody listens = icecast listeners + present devices (two-channel mode); null when icecast cannot be reached and no device is present
  listeners: number | null
  // icecast listeners only (null: unreachable), and the present devices: the engine decisions (hold, pushing to the stream) use the first
  icecast: number | null
  devices: number
  // listeners > 0, or somebody was seen within the grace window
  recentlyListening: boolean
  lastSeenAt: number | null
}

export class ListenerTracker {
  constructor(
    private db: Db,
    private icecast: Pick<IcecastApi, 'listeners' | 'reapGhosts'>,
    private now: () => number = () => Date.now(),
    private graceMs = LISTENER_GRACE_MS,
    // tells the engine when a station gets (or loses) its last listener: a relay bed is held while nobody listens
    private engine?: Pick<EngineApi, 'setHold'>,
    // devices in two-channel mode: they count as listeners, but never as stream listeners (the hold looks at icecast only)
    private devices?: Pick<DeviceHub, 'count'>,
  ) {}

  lastSeenAt(stationId: string): number | null {
    return this.db.select({ t: stations.lastListenerSeenAt }).from(stations).where(eq(stations.id, stationId)).get()?.t ?? null
  }

  recentlyAt(stationId: string, listeners: number | null): boolean {
    if ((listeners ?? 0) > 0) return true
    const seen = this.lastSeenAt(stationId)
    return seen !== null && this.now() - seen <= this.graceMs
  }

  private lastCount = new Map<string, number | null>()
  // the hold state the engine has been told (a failed call is not recorded, so the next sample retries it)
  private held = new Map<string, boolean>()

  // the engine lost the station (restart) and knows no hold state: it is sent again at the next sample
  resetHold(stationId: string) {
    this.held.delete(stationId)
  }

  private async syncHold(stationId: string, listeners: number | null) {
    // icecast unreachable: the state is unknown, the engine keeps what it has
    if (!this.engine || listeners === null) return
    const hold = listeners === 0
    if (this.held.get(stationId) === hold) return
    try {
      await this.engine.setHold(stationId, hold)
      this.held.set(stationId, hold)
    } catch {
      // the station is not in the engine yet (or it is down): retried at the next sample
    }
  }

  // the one rule of "who listens": icecast listeners + present devices (two-channel mode); null when icecast is unreachable and no device is present
  private async count(stationId: string) {
    const icecast = await this.icecast.listeners(stationId)
    const owner = this.db.select({ userId: stations.userId }).from(stations).where(eq(stations.id, stationId)).get()
    const devices = owner && this.devices ? this.devices.count(owner.userId) : 0
    const listeners = icecast === null && devices === 0 ? null : (icecast ?? 0) + devices
    return { icecast, owner, devices, listeners }
  }

  // listeners now, without recording anything (the admin counts)
  async listeners(stationId: string): Promise<number | null> {
    return (await this.count(stationId)).listeners
  }

  // asks icecast and records the sighting
  async observe(stationId: string): Promise<ListenerState> {
    const { icecast, owner, devices, listeners } = await this.count(stationId)
    // the listener count (or the stream coming / going) changed: the open pages refetch the live state
    if (this.lastCount.has(stationId) && this.lastCount.get(stationId) !== listeners) {
      if (owner) emitLive(owner.userId, 'live')
    }
    this.lastCount.set(stationId, listeners)
    await this.syncHold(stationId, icecast)
    if ((listeners ?? 0) > 0) this.db.update(stations).set({ lastListenerSeenAt: this.now() }).where(eq(stations.id, stationId)).run()
    return { listeners, icecast, devices, recentlyListening: this.recentlyAt(stationId, listeners), lastSeenAt: this.lastSeenAt(stationId) }
  }

  private sweeping = false

  // every station: keeps lastListenerSeenAt fresh even when nobody calls the API. A pass still running (slow icecast) is not started twice.
  async observeAll() {
    if (this.sweeping) return
    this.sweeping = true
    try {
      for (const st of this.db.select({ id: stations.id }).from(stations).all()) {
        await this.icecast.reapGhosts?.(st.id).catch(() => 0)
        await this.observe(st.id)
      }
    } finally {
      this.sweeping = false
    }
  }
}
