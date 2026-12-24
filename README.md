# NotBandLab

A free, fully client-side browser DAW — a protest against paywalling the studio
feature a music platform was founded on keeping free. Open it, make a song,
export it. No accounts, no analytics, no backend: your audio never leaves
your machine unless you explicitly start a collaboration session.

**Try it:** press ▶ on the demo song, then double-click any track row to add a
clip and start playing with the piano roll / drum sequencer. Everything autosaves
locally. Press `?` any time for keyboard shortcuts.

## Run it

```bash
npm install
npm run dev        # dev server (autoplay/mic best on localhost or HTTPS)
npm run build      # static bundle in dist/
npm run preview    # serve the built app
```

Deploy `dist/` to any static host (GitHub Pages, Netlify, any web server).
After the first load the app works offline (service worker caches the shell;
collaboration naturally needs network).

Optional build-time default signaling server URL:

```bash
VITE_SIGNALING_URL=wss://your-signaling-server.example.com npm run build
```

Users can also paste a signaling URL in the app's Share panel (stored only in
their browser).

## Collaboration server

`signaling_server.py` (already in this repo) is a tiny WebRTC signaling server
for Modal; it only introduces peers — project data and audio travel directly
between browsers. See its docstring for deploy commands. Clients connect to
`<server-url>/ws`. Notes:

- The invite link carries the room ID and a random secret in the URL fragment.
  Only the room ID is sent to the signaling server; the secret never leaves the
  browser except to authenticated peers. Peers prove knowledge of the secret
  with HMAC bound to both connections' DTLS certificate fingerprints before
  any project data flows.
- Mesh topology, up to 8 people. If a network blocks direct connections and no
  TURN relay is configured on the server, the app says so plainly and local
  work continues untouched.
- Edits merge conflict-free (per-entity versioned CRDT with tombstones);
  disconnect/reconnect converges. Undo only reverses *your own* edits.
- Without a configured signaling URL the Share panel explains why
  collaboration is unavailable; the DAW itself is complete without it.

## What it does

- **Arrange:** multitrack timeline (synth, drum, audio tracks), clips can be
  moved/trimmed/split/duplicated/looped/faded/deleted singly or in groups
  (Shift+click), snap grid with bypass, zoom/scroll, tempo/time-signature/key,
  loop region (drag the ruler's top edge).
- **Write:** piano roll with velocity lane + quantize; drum step sequencer
  (9 synthesized kit pieces); 6 synth presets and 4 drum kits, all procedurally
  generated (no samples to license); play from computer keyboard, on-screen keys
  or a MIDI controller; a loop library that previews in time with the project.
- **Record:** mic/interface audio and note recording with count-in, metronome,
  input selection, level meter, monitoring off by default, adjustable latency
  offset (Record panel → Latency calibration, includes a loopback procedure).
- **Mix:** per-track volume/pan/mute/solo/meters, reorderable FX chain
  (EQ, compressor, reverb, delay, distortion), master limiter, automation for
  volume/pan/reverb-wet applied identically in playback and export.
- **Keep:** multiple local projects with autosave (IndexedDB, localStorage
  fallback), import audio/MIDI/project files by picker or drag-and-drop,
  export WAV mixdown, per-track stems (ZIP), MIDI, and a self-contained
  project file. Full undo/redo.

## Engineering notes

See [docs/PLAN.md](docs/PLAN.md) for the data model, audio-engine design and
collaboration approach, including the documented tempo behaviour for audio
clips (musical position/length preserved; *Stretch* scales playback rate so
recorded loops stay in time, pitch following tempo in extremes).

Playback uses a lookahead scheduler driven by the audio clock (the UI never
shifts notes). Live playback and WAV export share one graph builder, rendered
offline with tails, so exports match what you hear. Heavy work (decoding,
rendering) runs off the playback path. Project format is versioned (`1`).

## Supported browsers

Best on current Chrome/Edge (desktop) — full Web MIDI, MediaRecorder and
IndexedDB support. Firefox and Safari work for arranging/mixing/export and
note recording via keyboard/on-screen keys; Web MIDI is unavailable there and
mic recording depends on each browser's MediaRecorder support. Microphone and
MIDI need a secure context (HTTPS or localhost). The layout is desktop-first
and usable on a tablet.

## Known limitations

- Recorded audio uses `MediaRecorder`; codec support varies by browser.
  Latency compensation is an adjustable offset (with a browser-suggested
  starting value) rather than a measured round-trip.
- With *Stretch* on, audio is rate-scaled (not time-stretched without pitch
  change), so extreme tempo changes shift pitch.
- MIDI import reads the first tempo/time-signature events; SMPTE divisions are
  approximated. Multi-segment tempo maps are not preserved.
- Concurrent edits to the *same* entity resolve last-writer-wins; different
  entities/notes always merge. A guest joining with a different unsynced song
  merges both songs — join from a fresh tab to adopt the host's project cleanly.
- Stems ZIP is stored uncompressed. Collaboration is limited to 8 peers and
  needs direct connectivity or a TURN relay on strict networks.

## Verification performed

Automated checks were run in a headless DOM/WebAudio harness (no real browser
was available in the build sandbox): app boot/demo/rendering, playback voice
scheduling and loop wrap, piano-roll editing, drum editor, mixer, library add,
undo/redo, audio import + scheduling, WAV export, project persistence across a
simulated reload (including loop region and mixer state), 16-track playback,
MIDI/WAV/ZIP/SHA-256 round-trips, CRDT convergence and per-user undo unit
tests, and a two-instance collaboration session against the real
`signaling_server.py` covering live sync, signaling loss, data-channel drop +
offline edits + rejoin convergence, and server-death/restart. Real-hardware
items — microphone recording/loopback timing within 10 ms, true WebRTC on
real networks, speaker output quality, and subjective dropout behaviour on a
laptop — could not be exercised in the sandbox and should be spot-checked in
a real browser (the in-app latency calibration procedure covers the timing
check).
