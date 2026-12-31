# agent-radio for iOS

A minimal native player for the agent-radio live Icecast stream. It exists to fix one thing: after iOS interrupts audio (for example keyboard dictation in another app), the app reconnects at the **live edge** instead of resuming a stale buffer.

How it works: on `AVAudioSession.interruptionNotification` `.began` the player item is dropped. On `.ended` (with or without `.shouldResume`) a brand new `AVPlayerItem` with a cache-busting query is opened, retrying with backoff (0.5, 1, 2, 4 ... 60 s) while the session is still busy. Headphones unplugged stops playback, stalls and failures reconnect, and returning to the foreground restarts if you still want playback.

Requirements: a Mac with Xcode 16+, an iPhone on iOS 17+.

## Build steps (Mac)

1. `brew install xcodegen`
2. `cd ios`
3. `xcodegen` (creates `AgentRadio.xcodeproj`)
4. `open AgentRadio.xcodeproj`
5. In Xcode select the `AgentRadio` target, then Signing & Capabilities:
   - set Team to your Apple ID (a free account works, but the app expires after 7 days);
   - change the Bundle Identifier to something unique, e.g. `com.yourname.agentradio` (the default `com.example.agentradio.app` is a placeholder; the same prefix is in `project.yml`).
6. Plug in the iPhone and unlock it. On the phone enable Settings, Privacy and Security, Developer Mode (it restarts the phone). After the first install, trust the developer under Settings, General, VPN and Device Management.
7. Pick the iPhone as the run destination and press Run.

Unit tests (`AgentRadioTests`): Product, Test, or `xcodebuild test -scheme AgentRadio -destination 'platform=iOS Simulator,name=iPhone 16'`.

Keeping it installed:
- Free Apple ID: re-run from Xcode every 7 days, or use AltStore / SideStore for automatic re-signing.
- Paid Apple Developer account: distribute through TestFlight (builds last 90 days).

## Using the app

1. Copy your personal stream link (`https://<host>/stream/<id>.mp3?k=<listen token>`) on the phone.
2. Open the app, tap Paste, then Save. The link is stored in the Keychain; the screen then shows only the host and a masked token. "Remove link" deletes it.
3. Tap the big Play button. Stop sets "do not resume"; Play and the lock screen play button both reconnect fresh.

## Server and sign-in

- The server address must be `https://` (a bare domain gets `https://`); `http://` is refused, because the session token would travel in clear. An `http` address saved by an older build counts as signed out.
- «Вийти» (Sign out) also calls `POST /api/auth/logout` (best effort, after the two-channel `DELETE voice/device`), stops playback and two-channel mode, drops a voice reply in progress and removes the stream link from the Keychain. An expired session (401) does the same cleanup without the logout call.
- The «⋯» menu opens the site pages the app has no screen for (`/connect`, `/history`, `/download`, `/invites`) in the browser, signed in: `POST /api/auth/site-link` gives a one-time address at the tap. No answer in 3 s, an error or an address of another host opens the plain page.
- Keychain items use `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (no backup or sync to another phone); items of earlier builds are migrated once at launch.
- Diagnostics (`POST /api/app/diag`) go in batches of at most 7 KB and 100 events; a 413 halves the batch.

## Two-channel mode

The only way the app plays; there is no mode or quality setting (the server has no mixed `/stream` any more):

- Music plays straight on the device, from `GET /api/app/queue`.
- Voice comes from the long poll `GET /api/app/voice/next`, and the music is ducked while it speaks.
- Server voice clips get +12 dB on the device (`VoiceBoost`: speech EQ, gain, then a look-ahead peak limiter at -1 dBFS) before playback; the «Голос» slider scales on top.
- «Голос без музики» («Рівні»): both ears, left or right. The one ear applies only while no music plays (ours or another app's) and not on the phone's own speaker; with music the voice is in both.
- A message without a server clip is read by the phone: `spokenText` (else `text`) with the best installed voice of `settings.lang`; a missing voice is logged.
- «Мова зведень» sets `settings.lang` for the account (all devices). It offers only languages with a server voice or a voice on the device; a language without a server voice is sent with `voice: "device"`. The language of the app itself is the one of iOS (uk, en).
- «Хто читає» lists the server voices of `settings.lang` and the voices of the device. A device voice is stored on the device; the server gets `voice: "device"` and makes no clips.
- Server side: `docs/voice-channel.md`.

The sources are the server's stations and the folders of the device; the server's own folders and playlists are not shown.

Music from the device («На пристрої» tab in the sources):

- «Додати папку» opens the system folder picker (On My iPhone, iCloud Drive, Files); several folders can be added, swipe a row to remove it. Access is kept as security-scoped bookmarks in UserDefaults; each row shows its track count (mp3, m4a, aac, wav, flac, aif, scanned recursively).
- The «Музика» switch and the volume sliders in «Рівні» belong to the phone in this mode (saved on the device, the station is not touched). There is no separate pause: the lock screen, the headset and unplugged headphones set the same switch.
- Picking a folder plays its files on the device (shuffle by default, the «Вперемішку» switch turns it into path order) and sets the server source to silence, so the server streams no music. The choice is local to the device; if the station is switched to a real source elsewhere, the phone folder is dropped.
- Title and artist come from the file tags, else from the file name. Next/previous work from the lock screen.
- Audio longer than 20 minutes resumes from the saved position (per file, UserDefaults).
- Voice, ducking, calls and the keep-alive work as before. Code: `AgentRadio/LocalMusic.swift`, the local branch in `MusicChannel`.

Presence and «listening»:

- The device counts as present while it polls. Presence ends at once when the mode is switched off, because the app sends `DELETE /api/app/voice/device`. If the app dies, presence ends 60 s after its last poll.
- Agents' «listening» adds the server's 180 s listener grace on top.
- So after a switch-off agents see «not listening» after about 3 min. After a crash or kill it takes up to about 4 min (240 s).

Background keep-alive (compile flag `BACKGROUND_KEEPALIVE`):

- While our music is silent or yields to another app, a near-silent loop keeps the app alive so the voice still arrives in the background.
- The flag is on in Debug and Probe (personal builds) and off in Release (App Store, App Review 2.5.4).
- Without it, background voice works only while our music plays, and the app says so under the title.

## Reading the log

Open the Log row (menu, «Журнал»): the last 1000 events with timestamps (launch info, interruptions with all fields, route changes, reconnects, errors, ICY titles, every `ui:` user action and remote command, `state:` lines). «Copy log» copies the screen, «Share log» exports all log files joined as one text file.

The same lines are appended to a file on the device: `Library/Caches/logs/radio.log` (flushed at least every 2 s, on background and before termination; at 2 MB it rotates to `radio.1.log` ... `radio.4.log`; writable while the phone is locked). Tokens, `k=` values, signed url queries and message text are never logged; ids are cut to 8 characters. Pull the files from a connected phone:

```
xcrun devicectl device copy from --device <id> --domain-type appDataContainer --domain-identifier <bundle id> --source Library/Caches/logs --destination <dir>
```

Lines worth knowing: `state:` (one compact line every 30 s while playing, and at once on any change; only changes go to the server diagnostics), `http: FAIL|slow` (failed requests and those slower than 3 s), `net:`, `thermal:`, `power:`, `app:`, `scene:`, `watchdog:`, `stale interruption:`, `hold ... is stale`, `session: activation failed`. The server diagnostics file is shared and small, so routine lines (`poll ok`, the 30 s `state:`) stay in the local file.

## Self-recovery of two-channel mode

- An explicit user play (switch, lock screen, headset, play button) always wins: a stale interruption hold and a yield are cleared (not during a call), the session is activated again, the keep-alive restarted. An ongoing "other app plays" hint is not obeyed again until it goes false and comes back.
- An interruption `.began` without `.ended` is recovered when the headset mic route (bluetoothHFP) is left (also in the background), on foreground with a non-HFP route, and by a 30 s timer in the foreground. While HFP is still the route, nothing is recovered by timer. Never during a call or our own recording. Recovery needs `setActive(true)` to succeed first (retries after 0.3, 0.5 s, then every 0.7 s up to about 12 s, then 2, 4, 8 s, then every 30 s; only the first failure, every fifth retry and the success are logged); only then holds are released.
- Media services reset rebuilds the mode (music switch, folder and the second of a phone file are kept).
- `PlaybackWatchdog`: no position progress for 15 s reopens the item, 20 s later rebuilds the mode, then back off 60 / 120 / 300 s.
- The voice poll is restarted when it is dead or stuck; on foreground a poll older than 40 s is cut and made again. A hanging clip is stopped and retried once, a hung queue goes on, holds that outlived their reason are released. With the music off, the session and the keep-alive loop are verified at once, after 1 s and after 5 s.
- A "pause" from the headphones is ignored (logged with the reason) while a dictation holds the audio (the headset mic is in use, or the interruption is under 3 s old), for 3 s after the audio came back from an interruption and for 3 s after a route change to or from bluetoothHFP: the headphones send it on their own around a dictation. Real presses outside these windows still toggle the music; play, next and previous are never ignored.
- One device plays in two-channel mode: when a person starts it (the play button) the app sends POST voice/claim, every voice/next poll carries claim=1, and a device that is told `takenOver` stops by itself (and shows "The radio plays on another device"). A takenOver answer is ignored while the claim is not confirmed; a 404 on claim means an old server. A rebuild or a resume never claims.
- The state line also has the buffered seconds ahead, stalls and bitrates of the music item, and the output port with sample rate and IO buffer; item error log entries are logged as code and domain only.
- The status line next to the play button shows the real state (music, voice only, recovering, paused, on a call, no server, audio problem).

The UI is Ukrainian by default, English on phones set to English (`AgentRadio/uk.lproj`, `AgentRadio/en.lproj`: `Localizable.strings`, `Localizable.stringsdict` for the track plurals, `InfoPlist.strings` for the microphone text). `CFBundleDevelopmentRegion` stays `uk`. A test checks that both languages have the same keys and that every key used in the code exists.
