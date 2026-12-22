// What uploaded files are doing on a station right now (in memory: it only matters while a file plays or waits for its turn).
interface Item {
  id: string
  title: string
  lengthMs: number
  endsAt: number
  // the engine reported that it plays (endsAt then counts from the real start)
  started: boolean
}

export class Airing {
  private items = new Map<string, Item[]>()

  private list(stationId: string): Item[] {
    const now = Date.now()
    const live = (this.items.get(stationId) ?? []).filter((i) => i.endsAt > now)
    if (live.length) this.items.set(stationId, live)
    else this.items.delete(stationId)
    return live
  }

  // a file that waits for its turn ends after the files before it: the end is counted from their end, not from the push
  private rechain(list: Item[]) {
    let from = Date.now()
    for (const i of list) {
      if (!i.started) i.endsAt = from + i.lengthMs
      from = Math.max(from, i.endsAt)
    }
  }

  // `id` tells files apart (the message id); a second file does not replace the first
  start(stationId: string, title: string, durationSec: number, id = title) {
    const list = this.list(stationId)
    if (list.some((i) => i.id === id)) return
    list.push({ id, title, lengthMs: durationSec * 1000, endsAt: 0, started: false })
    this.rechain(list)
    this.items.set(stationId, list)
  }

  // the engine says this file plays since `startedMs`: its end counts from there
  begin(stationId: string, id: string, startedMs: number) {
    const list = this.list(stationId)
    const item = list.find((i) => i.id === id)
    if (!item || item.started) return
    item.started = true
    item.endsAt = startedMs + item.lengthMs
    this.rechain(list)
    if (item.endsAt <= Date.now()) this.end(stationId, id)
  }

  // the file is over (or never started)
  end(stationId: string, id: string) {
    const list = this.list(stationId).filter((i) => i.id !== id)
    this.rechain(list)
    if (list.length) this.items.set(stationId, list)
    else this.items.delete(stationId)
  }

  // the file that plays now (or the first one waiting for its turn); `skip` leaves out the files it names
  current(stationId: string, skip?: (id: string) => boolean): { id: string; title: string; endsAt: number } | null {
    return this.list(stationId).find((i) => !skip?.(i.id)) ?? null
  }
}
