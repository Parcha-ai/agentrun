---
packages: @parcha/agentrun-computer
kind: fix
---
The Android driver says what stands in front of an app. An `apps.launch` that times out behind Android's permission screen says the app was started and a question waits to be answered. A `ui.act` scroll without `foreground` that an element accepts without moving tries the element's other action for the same direction once.
