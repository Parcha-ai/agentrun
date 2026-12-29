---
packages: @parcha/agentrun-serve
kind: fix
---
Two fixes to what a trigger keeps sealed. A webhook secret that one server rotated and another then replaced or removed stays cut from what runs say after a restart: each server counted the replaced secrets on its own, so the second could write over the first's record of one. And a polled trigger (email, feed) whose saved position was sealed under another seal key now fails its check and says to turn it off and on, where before it started from the newest item and skipped what waited, without saying so.
