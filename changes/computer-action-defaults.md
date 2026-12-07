---
packages: @parcha/agentrun-computer
kind: feature
---
`batchMs(actions)` says how long an `input.actions` batch takes at least before it is sent: its waits, holds and the `ms` its actions name, and where `ms` is left out the computer's own (`DEFAULT_ACTION_MS`: a `long_press` 800 ms, a `swipe` 300, a `pinch` 400 on a phone), `TAP_GAP_MS` (60) in a double tap and `KEY_SETTLE_MS` (100) before an action that follows a `key`. `DEFAULT_DRAG_MS` (300) is how long a phone's `ui.act` drag step that names no `ms` takes. A caller with a deadline counts a batch with them; a test reads each one where its driver declares it.
