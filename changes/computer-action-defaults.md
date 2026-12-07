---
packages: @parcha/agentrun-computer
kind: feature
---
`batchMs(actions)` says how long an `input.actions` batch takes at least before it is sent: its waits, holds and the `ms` its actions name, and where `ms` is left out the computer's own (`DEFAULT_ACTION_MS`: a `long_press` 800 ms, a `swipe` 300, a `pinch` 400 on a phone), `TAP_GAP_MS` (60) in a double tap and `KEY_SETTLE_MS` (100) before an action that follows a `key`. `DEFAULT_DRAG_MS` (300) is how long a phone's `ui.act` drag step that names no `ms` takes, and `actStepsMs(steps, foreground)` how long a `ui.act`'s steps hold a phone at least: its drags, and with the foreground a right click's `UI_RIGHT_CLICK_MS` (800), `UI_CLICK_GAP_MS` (60) between a click's taps, and a scroll's swipe (its larger of `dx` and `dy` in ms, 300 at least, plus `UI_SCROLL_GAP_MS`, 30). A caller with a deadline counts a batch with them; a test reads each one where its driver declares it.
