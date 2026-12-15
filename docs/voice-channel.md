# Two-channel mode (server contract)

A device (the iOS app) plays the music itself from its source and fetches voice messages separately; it never opens `/stream`. The stream path (Liquidsoap + Icecast) works exactly as before. Auth of every `/api/app/*` route below is the signed-in session (cookie + CSRF check on non-GET), except the track download.

## `GET /api/app/queue`

What the user's station plays now:

- relay: `{"type":"relay","url"}`
- folder or own playlist: `{"type":"tracks","order":"shuffle"|"sequential","tracks":[{id,title,artist,durationSec,url}]}` (at most 5000, in the order the engine uses: a folder by path, an own playlist by position)
- silence, or music switched off: `{"type":"silence"}`

`url` is absolute (`PUBLIC_URL`) and signed: `/api/track/<id>?e=<expiry ms>&s=<signature>`. The signature is an HMAC-SHA256 with the app secret over purpose + track id + expiry (24 h), compared in constant time. The route needs no session and serves only that track's file, with `Range`. Bad signature: 403, expired: 410, unknown track: 404. The signature is in the query string, which neither the app log (path only) nor the front proxy log keeps.

## `GET /api/app/voice/next?device=<id>&wait=<0..25>`

Long poll. `device` matches `[A-Za-z0-9-]{1,64}`. Answer: `{"messages":[{id,session,text,durationSec,createdAt,audioUrl}]}`, oldest first, empty after `wait` seconds (`durationSec` is null for a spoken message whose length is unknown). `audioUrl` is the path `/api/app/history/<id>/audio` (same session auth).

- An open poll, or one seen within 60 s, means the device is present. An abort of the request frees the poll.
- At most 10 devices with an open poll per user (429 `too_many_polls`); a new poll of the same device replaces its old one.
- A device never gets a message handed over before it became present, and gets each message at most twice (once per hand-over round).

`DELETE /api/app/voice/device?device=<id>` ends the presence at once.

## `POST /api/app/voice/:id/state`

Body `{"device","state":"started"|"played"|"failed"}`. Own messages only (404 otherwise); idempotent; a finished message never moves back. With several devices the first `started` / `played` sets the status, and `failed` counts only when no device is playing the message and every device that got it has failed (reason `device_failed`).

## Presence and delivery

- "Somebody listens" for agents is Icecast listeners plus present devices: `listeners` and `listening` of `/api/status` and of the say / play / replay result, the live view. Every sighting also refreshes `stations.lastListenerSeenAt`, so the 180 s grace survives an app restart. The engine hold (stop downloading relays) looks at Icecast listeners only. With Icecast unreachable and no device present the old 503 stays; with a device present the message still reaches the device.
- Icecast listeners present: the message is pushed to the engine as before and, when devices are present, also handed to them (`messages.route = 'both'`); its status follows the engine and device reports are ignored.
- Only devices present (`route = 'device'`, nothing is pushed to the engine): onair, then `started` gives playing, `played` gives aired. No `started` within 30 s: offered once more, then failed (`not_started`). Every device gone before the start: back to waiting while the message is younger than the 180 s hold, then it goes to whoever returns. A playing message without `played` ends after its length plus a minute.
- Uploaded audio (`/api/play`) and the routing announcements go to devices the same way; learn-mode intros stay engine-only.
