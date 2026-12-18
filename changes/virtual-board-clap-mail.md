---
packages: repo
kind: feature
---
Simulate a double clap on a paired virtual board with `arm()` and `doubleClap()`. The CLI keeps its enrollment across runner handoffs and transient disconnects. Only the socket reconnects. The driver refuses reused event IDs before sending. The reviewed clap guest dances only when the event ID and peak match a fresh test reading. A separate mail example requests clip 1 as a simulated cue. Tool receipts identify the simulator with `simulated: true` and report `effectsApplied: false`. Neither example plays audio.
