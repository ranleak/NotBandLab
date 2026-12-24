# NotBandLab — plan & significant decisions

## Product shape
Static Vite + TypeScript app, no framework, no backend. Audio: Web Audio API.
Storage: IndexedDB (project JSON + audio ArrayBuffers keyed by content hash),
localStorage fallback. Offline: service worker (cache-first for built assets)
after first load; collaboration needs network by definition.

## Data model (all musical time in beats; 1 beat = quarter note)
- `Project`: tempo, time signature (num/den), key, loop region, master volume,
  scalar version stamps, lamport clock, tombstones.
- `Track`: kind (instrument|drums|audio), colour, volume/pan/mute/solo,
  instrument preset + params, ordered FX chain, `order` for reordering.
- `Clip` (top-level, `trackId`): start/length/offset in beats, loop flag,
  per-clip gain + fades, `contentLength`, notes (synth/drums) or
  `audioId`+`audioHash` (audio).
- `Note`: pitch (MIDI; GM drum map for drum tracks), start/duration in beats
  relative to clip, velocity. Drum step editor is a view over 16th-note notes.
- `AutomationPoint`: absolute beat, lane (volume|pan|reverb wet), value.
- `AudioAsset` (stored separately, never inside project JSON): id = SHA-256
  of bytes, name, duration, decode info. Project references assets by hash so
  collaboration can transfer missing audio by content.

### Tempo-change decision (documented behaviour)
Musical clips (notes/steps) are stored in beats and stay aligned when tempo
changes. Audio clips keep their musical start/length. With **Stretch** on
(default for recorded/imported loops) playback rate is scaled so the audio
still fills its musical length (pitch follows tempo for extreme changes).
With Stretch off the audio plays at its original speed and may end early
inside the clip. This keeps recorded loops in time after tempo edits.

## Audio engine
One graph builder used for both live playback and offline export:
source voices → clip gain/fades → track FX chain → pan → volume →
analyser → master gain → limiter (DynamicsCompressor) → destination.
Live: lookahead scheduler (25 ms tick, 120 ms horizon) driven purely by
`AudioContext.currentTime`; the playhead is derived from the audio clock so
a busy/backgrounded UI cannot shift notes. Looping uses a monotonic
"virtual beat" mapped onto the loop region, so note times stay continuous.
Stop/seek/restart cancels tracked voices with 5 ms fades (no clicks).
Instruments and drum kits are fully synthesized (oscillators + generated
noise + generated impulse responses); loops in the library are generated
note patterns. Export renders the same graph into an `OfflineAudioContext`
plus a 2 s tail, so exported WAV matches playback.

## Collaboration (optional, off by default)
Entity-level last-writer-wins CRDT: every track/clip/note/FX/automation
entity and every scalar (tempo, loop…) carries a `(version, peerId)` stamp;
deletions are tombstones. Merging is deterministic, so peers converge after
any partition once they re-exchange state (anti-entropy on (re)connect and
on request). Undo stores inverse entity patches for *your own* edits only
and re-applies them as new versions, so it never reverts a peer's work.
Transport is a full WebRTC mesh over data channels introduced by the
existing signaling server (implemented exactly to its protocol: greater
peer ID wins offer glare, ICE candidates held until the remote description,
no auto-reconnect after 4000/4003/4009/4010, peer connections survive
signaling loss). Before any project data flows, peers prove knowledge of
the room secret from the URL fragment with HMAC bound to both DTLS
certificate fingerprints. Audio moves by content hash in 16 KiB base64
chunks with bufferedAmount backpressure and SHA-256 verification; the
project stays usable while audio is in flight. All peer input is treated
as untrusted: size-capped, structurally validated, rendered via textContent.

## Priorities honoured
Reliable audio + saving → arranging/notes/drums → recording/export →
mixing/FX/automation → collaboration → extras (library, calibration tools).
Anything not finished is left out of the UI rather than shipped dead.
