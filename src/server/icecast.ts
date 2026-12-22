import { countPlayers, ghostIds, type IcecastClient, MONITOR_UA, parseListClients } from './players'

// Listener counts from the icecast admin stats (public JSON, internal network only).
export interface IcecastApi {
  // listeners of the mount; 0 when the mount is not live, null when icecast cannot be reached
  listeners(stationId: string): Promise<number | null>
  // mount is live
  isUp(stationId: string): Promise<boolean | null>
  // ICY title of what plays now (relay metadata / track tags), null when unknown
  title?(stationId: string): Promise<string | null>
  // closes ghost connections of a mount (older connections of a player that reconnected); returns how many were killed
  reapGhosts?(stationId: string): Promise<number>
  // closes every listener connection of both mounts of a station (the listen link was rotated or the user was disabled); returns how many were killed
  killListeners?(stationId: string): Promise<number>
}

interface IcecastSource {
  listenurl?: string
  listeners?: number
  title?: string
  yp_currently_playing?: string
}

export { MONITOR_UA }

// the light (AAC) mount of a station is `/<id>-lo`: its listeners are the station's listeners too
export const MOUNT_LO = '-lo'

// The engine appends the broadcast minute to the title (" [14:32]", a lag marker for the listener, see radio.liq); the UI does not show it.
export function cleanTitle(raw: string | undefined | null): string | null {
  const t = (raw ?? '').replace(/\s*\[\d\d:\d\d\]$/, '').trim()
  return t && t !== 'agent-radio' ? t : null
}

export class IcecastStats implements IcecastApi {
  constructor(
    private baseUrl: string,
    private fetchImpl: typeof fetch = fetch,
    // admin credentials (listclients); without them the monitor probes are counted
    private admin: { user: string; password: string } | null = null,
  ) {}

  // connections of a mount (admin listclients, mount = "/<id>" or "/<id>-lo"); null when unknown
  private async clients(mount: string): Promise<IcecastClient[] | null> {
    if (!this.admin) return null
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/admin/listclients?mount=${mount}`, {
        headers: { Authorization: this.auth() },
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return null
      return parseListClients(await res.text())
    } catch {
      return null
    }
  }

  private auth(): string {
    return `Basic ${Buffer.from(`${this.admin?.user}:${this.admin?.password}`).toString('base64')}`
  }

  // the live mounts of a station: the main one and the light one (`/<id>-lo`, see MOUNT_LO); undefined when icecast cannot be reached
  private async mounts(stationId: string): Promise<{ main: IcecastSource | null; lo: IcecastSource | null } | undefined> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/status-json.xsl`, { signal: AbortSignal.timeout(5_000) })
      if (!res.ok) return undefined
      const stats = (await res.json()) as { icestats?: { source?: IcecastSource | IcecastSource[] } }
      const src = stats.icestats?.source
      const all = src === undefined ? [] : Array.isArray(src) ? src : [src]
      return {
        main: all.find((s) => s.listenurl?.endsWith(`/${stationId}`)) ?? null,
        lo: all.find((s) => s.listenurl?.endsWith(`/${stationId}${MOUNT_LO}`)) ?? null,
      }
    } catch {
      return undefined
    }
  }

  private async mount(stationId: string): Promise<IcecastSource | null | undefined> {
    const m = await this.mounts(stationId)
    return m === undefined ? undefined : m.main
  }

  // distinct players (see players.ts), not connections, over both mounts of the station (a player is counted once whichever
  // quality it listens to); without admin credentials the raw connection count
  async listeners(stationId: string): Promise<number | null> {
    const m = await this.mounts(stationId)
    if (m === undefined) return null
    const live = [m.main && `/${stationId}`, m.lo && `/${stationId}${MOUNT_LO}`].filter((x): x is string => !!x)
    const n = (m.main?.listeners ?? 0) + (m.lo?.listeners ?? 0)
    if (n === 0) return 0
    const lists = await Promise.all(live.map((mount) => this.clients(mount)))
    if (lists.some((l) => l === null)) return n
    return countPlayers(lists.flat() as IcecastClient[])
  }

  // Kills the ghost connections of a station (older connections of a player that has a newer one on either mount, see ghostIds); returns how many.
  async reapGhosts(stationId: string): Promise<number> {
    const mounts = [`/${stationId}`, `/${stationId}${MOUNT_LO}`]
    const lists = await Promise.all(mounts.map((mount) => this.clients(mount)))
    if (lists.every((l) => l === null)) return 0
    const mountOf = new Map<string, string>()
    lists.forEach((l, i) => {
      for (const c of l ?? []) mountOf.set(c.id, mounts[i] as string)
    })
    let killed = 0
    for (const id of ghostIds(lists.flatMap((l) => l ?? []))) {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/admin/killclient?mount=${mountOf.get(id)}&id=${encodeURIComponent(id)}`, {
          headers: { Authorization: this.auth() },
          signal: AbortSignal.timeout(5_000),
        })
        if (res.ok) killed++
      } catch {
        // the next sweep tries again
      }
    }
    return killed
  }

  // Kills every connection on both mounts of a station. Best effort: icecast not reachable or no admin credentials -> 0.
  // (The watchdog's probe is cut too when it happens to be connected; it only reconnects at its next run.)
  async killListeners(stationId: string): Promise<number> {
    const mounts = [`/${stationId}`, `/${stationId}${MOUNT_LO}`]
    const lists = await Promise.all(mounts.map((mount) => this.clients(mount)))
    let killed = 0
    for (const [i, list] of lists.entries()) {
      for (const c of list ?? []) {
        try {
          const res = await this.fetchImpl(`${this.baseUrl}/admin/killclient?mount=${mounts[i]}&id=${encodeURIComponent(c.id)}`, {
            headers: { Authorization: this.auth() },
            signal: AbortSignal.timeout(5_000),
          })
          if (res.ok) killed++
        } catch {
          // the listener is gone or icecast is busy: nothing more to do
        }
      }
    }
    return killed
  }

  async isUp(stationId: string): Promise<boolean | null> {
    const m = await this.mount(stationId)
    return m === undefined ? null : m !== null
  }

  async title(stationId: string): Promise<string | null> {
    const m = await this.mount(stationId)
    return cleanTitle(m?.title)
  }
}
