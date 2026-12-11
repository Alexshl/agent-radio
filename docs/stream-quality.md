# Stream quality (main and light stream)

Every station has two streams of the same audio and titles (the `[HH:MM]` lag marker included):

| | URL | icecast mount | format |
|---|---|---|---|
| main | `/stream/<id>.mp3?k=<token>` | `/<id>` | MP3, `STREAM_BITRATE` (default 192 kbps) |
| light | `/stream/<id>-lo.aac?k=<token>` | `/<id>-lo` | AAC-LC in ADTS (`audio/aac`), stereo 44.1 kHz, `STREAM_LO_BITRATE` (default 64 kbps) |

Same listen token, same auth (`/internal/stream-auth` accepts exactly these two pairings; `<id>-lo.mp3` and `<id>.aac` are 404).
The choice is per player / connection, not per station: two devices on one station may use different streams.
API: `GET /api/app/radio` returns `station.webStreamPath` (main, same-origin path) and `station.webStreamLoPath` (light); `station.listenUrl` / `station.listenLoUrl` are the absolute URLs (public URL). The light fields may be missing on an older server: then there is only the main stream.
Send the same `pid=<player id>` query on both (the app counts players, a player on both mounts counts once).

## Device setting

`auto` (default) | `high` | `low`, stored on the device (web: `localStorage["ar-stream-quality"]`).
`high` always plays the main stream, `low` always the light one; the setting change re-opens a playing stream on the new URL.

## Auto rule (web player, `src/client/lib/stream-quality.ts`, `player-controller.ts`)

- Start on the main stream.
- A "drop" is the start of a reconnect episode of a live stream: a network/server error, `ended`, a stall with no progress for 8 s, or a cut that Safari reports as a pause. The retries of one episode count as one drop.
- 2 drops within 60 s -> switch to the light stream (the re-open that follows the drop already uses the light URL). The drop history is cleared on the switch.
- On the light stream: every drop only postpones the way back. After 5 minutes without a drop the main stream is tried again with a normal re-open (a fresh connection at the live edge). If it breaks twice within 60 s it goes light again.
- A new start (Play) on a device that stayed light for less than 5 quiet minutes starts on the light stream.
- UI: a small select in the player bar; in auto the active stream is shown ("Auto · 64k").
Constants: `AUTO_TROUBLE_COUNT = 2`, `AUTO_TROUBLE_WINDOW_MS = 60 000`, `AUTO_RECOVER_MS = 300 000`.

## Server notes

- Listener counting sums both mounts of a station (`IcecastStats.listeners`), the hold/"is listening" logic uses it unchanged.
- The `-lo` mount costs one more AAC encoder per station in the engine (fdkaac).
