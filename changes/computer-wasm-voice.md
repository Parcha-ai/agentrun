---
packages: @parcha/agentrun-computer
kind: feature
---
Hosts can pass a run-scoped `readVoice` adapter to `createSurface` and use `voice_file` with WebAssembly text on a device that advertises `wasm.voice_ulaw8`. The surface rejects invalid or oversized audio and pre-embedded voice sections before dispatch. A completed voice call must confirm clip 3 and the full module hash and size. Physical playback requires `effectsApplied: true`. When the driver advertises `wasm.simulated: true`, the surface labels Wasm receipts `simulated: true` and requires `effectsApplied: false`. An unconfirmed call is never retried automatically.
