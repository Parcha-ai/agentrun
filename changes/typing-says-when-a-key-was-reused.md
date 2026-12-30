---
packages: @parcha/agentrun-computer
kind: fix
---
Typing on a Linux desktop says when its text may have arrived wrong. A character the keyboard has no key for (any CJK character, é on a US map) borrows a free key, and the key used longest ago is given to a new character when none is free. A program slow to read its keys could then show the new character in place of the old, and the answer said only that the typing was done. `input.actions` now answers a `note` when a key pressed in the last 10 s was given away, the `act` tools print it, and a key rests 1 s before it is given away (it was 250 ms).
