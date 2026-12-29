# Two-channel mode (server contract)

A device (the iOS app) plays the music itself from its source and fetches voice messages separately; it never opens `/stream`. The stream path (Liquidsoap + Icecast) works exactly as before. Auth of every `/api/app/*` route below is the signed-in session (cookie + CSRF check on non-GET), except the track download.

## `GET /api/app/queue`

What the user's station plays now:

- relay: `{"type":"relay","url"}`
- folder or own playlist: `{"type":"tracks","order":"shuffle"|"sequential","tracks":[{id,title,artist,durationSec,url}]}` (at most 5000, in the order the engine uses: a folder by path, an own playlist by position)
- silence, music switched off, or a missing / empty folder or playlist: `{"type":"silence"}`
- `?ignoreSwitch=1`: the station's music switch is ignored (the device keeps its own switch in two-channel mode); the source decides as above

`url` is absolute (`PUBLIC_URL`) and signed: `/api/track/<id>?e=<expiry ms>&s=<signature>`. The signature is an HMAC-SHA256 with the app secret over purpose + track id + expiry (24 h), compared in constant time. The route needs no session and serves only that track's file, with `Range`. Bad signature: 403, expired: 410, unknown track: 404. The signature is in the query string, which neither the app log (path only) nor the front proxy log keeps.

## `GET /api/app/voice/next?device=<id>&wait=<0..25>`

Long poll. `device` matches `[A-Za-z0-9-]{1,64}`. Answer: `{"messages":[{id,session,text,durationSec,createdAt,audioUrl}]}`, oldest first, empty after `wait` seconds (`durationSec` is null for a spoken message whose length is unknown). `audioUrl` is the path `/api/app/history/<id>/audio/voice` (same session auth; a path, not a query: the app would encode a `?`).

- An open poll, or one seen within 60 s, means the device is present. An abort of the request frees the poll.
- At most 10 devices with an open poll per user (429 `too_many_polls`); a new poll of the same device replaces its old one.
- A device never gets a message handed over before it became present, is offered a message up to 2 times (a new hand-over round or a repeat 30 s later, see below), counted in the server's memory only: an app restart resets the count, so repeats are possible and the client must drop a message whose id it already knows, and never again after it reported `started` or `played`. A message that finished meanwhile (the engine played a mixed one, another device played a device one) is still offered, up to 180 s after the push, to every device that was present at the push and has not reported it. If the response of a poll is lost the device gets the same message once more, at least 30 s after the first offer, when it has reported nothing (inside the 180 s window; also for mixed and finished messages). The client dedupes by message id and REPEATS its last report when it gets an id it already knows.

`DELETE /api/app/voice/device?device=<id>` ends the presence at once; agents still see `listening` for the 180 s grace after it (measured on prod on 2026-12-20: switch-off to `listening: no` in about 3 min).

## Backlog: only the latest messages sound

A device may collect messages for hours without playing them (headphones off). The app fetches a clip right before it plays it, so the server cuts the backlog there: a message is stale when it is older than 3 minutes, never started on a device (for a device-only message: never started at all) and 5 or more newer messages went to devices. Replays and routing announcements are never stale and do not count.

- `GET <audioUrl>` of a stale message answers 200 with 0.05 s of silent WAV (`no-store`), never an error: the app would read the text aloud. `GET /api/app/history/<id>/audio` (history, manual listening) always serves the real clip.
- The message becomes `skipped` / `stale` and is not offered to any device; later `started` / `played` / `failed` reports do not change that. A mixed message that the engine has queued, started or played keeps its status, the device still gets silence.
- While a backlog is played, its latest 5 stay playable for 10 minutes (in memory), so a new arrival does not push one of them out.
- The voice poll applies the same rule and does not hand stale messages over.

## `POST /api/app/voice/:id/state`

Body `{"device","state":"started"|"played"|"failed"}`. Own messages only (404 otherwise); idempotent (the client may repeat a report any time); a finished message never moves back. Reports are recorded per device for device-only and mixed messages; a mixed message's status still follows the engine. A report is accepted while the message is back in `waiting` (if the device had it; after an app restart any device may report a message whose stored route is `device`/`both`) and after `failed`/`not_started` or `skipped`/`expired` (a late true report wins; for a mixed message too, over the engine's `not_started`). A report refreshes the sighting of a present device only; it never brings a deleted or long gone device back. With several devices the first `started` / `played` sets the status, and `failed` counts only when nobody started it and no present device can still play it (reason `device_failed`).

## Presence and delivery

- "Somebody listens" for agents is Icecast listeners plus present devices: `listeners` and `listening` of `/api/status` and of the say / play / replay result, the live view. Every sighting also refreshes `stations.lastListenerSeenAt`, so the 180 s grace survives an app restart. The engine hold (stop downloading relays) looks at Icecast listeners only. With Icecast unreachable and no device present the old 503 stays; with a device present the message still reaches the device.
- Icecast listeners present: the message is pushed to the engine as before and, when devices are present, also handed to them (`messages.route = 'both'`); its status follows the engine and device reports are ignored.
- A message behind another one that the device is playing (or was handed over earlier and is unfinished, bounded by its length plus a minute, 5 minutes when unknown) does not run the start timeout. When a stream listener connects while a device message is unstarted, it is also pushed to the engine at once (`route = 'both'`).
- Only devices present (`route = 'device'`, nothing is pushed to the engine): onair, then `started` gives playing, `played` gives aired. No `started` within 30 s: offered once more; if round 2 also gets none, the message is held once as waiting while younger than 180 s (no third offer to a device), then failed (`not_started`). Every device gone before the start: back to waiting (the route is kept) while the message is younger than the 180 s hold, then it goes to whoever returns. A playing message without `played` ends after its length plus a minute.
- Uploaded audio (`/api/play`) and the routing announcements go to devices the same way; learn-mode intros stay engine-only.

Presence is not instant on a crash: after the app dies (no DELETE), the device stops counting as present after 60 s, and agents may still see `listening` for up to about 240 s (60 s presence plus the 180 s grace).
