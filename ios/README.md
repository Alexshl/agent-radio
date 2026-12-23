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
- Keychain items use `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (no backup or sync to another phone); items of earlier builds are migrated once at launch.
- Diagnostics (`POST /api/app/diag`) go in batches of at most 7 KB and 100 events; a 413 halves the batch.
- Stream quality «Авто»: two drops within 60 s go to the 64k stream; after 5 quiet minutes the main stream is opened again (as in the web player, `docs/stream-quality.md`).

## Two-channel mode

The setting «Відтворення» in «Рівні» chooses between «Звичайний потік» (the mixed `/stream`, the default) and «Два канали»:

- Music plays straight on the device, from `GET /api/app/queue`.
- Voice comes from the long poll `GET /api/app/voice/next`, and the music is ducked while it speaks.
- `/stream` is not opened in this mode.
- Server voice clips get +12 dB on the device (`VoiceBoost`: speech EQ, gain, then a look-ahead peak limiter at -1 dBFS) before playback; the «Голос» slider scales on top.
- «Голос без музики» («Рівні»): both ears, left or right. The one ear applies only while no music plays (ours or another app's) and not on the phone's own speaker; with music the voice is in both.
- Server side: `docs/voice-channel.md`.

Music from the phone («На телефоні» tab in the sources, two-channel mode only; in stream mode the tab shows a hint):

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

Open the Log row at the bottom of the screen: the last 200 events with timestamps (interruption began/ended with raw options and reason, route changes, reconnects, errors, ICY titles). Tap "Copy log" and paste it where you need it. To learn what dictation sends: play, dictate in another app, return, and copy the log.

The UI is Ukrainian by default, English on phones set to English (`AgentRadio/uk.lproj`, `AgentRadio/en.lproj`: `Localizable.strings`, `Localizable.stringsdict` for the track plurals, `InfoPlist.strings` for the microphone text). `CFBundleDevelopmentRegion` stays `uk`. A test checks that both languages have the same keys and that every key used in the code exists.
