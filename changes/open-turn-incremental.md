---
packages: @parcha/agentrun-kernel
kind: fix
---
`openTurn` now costs the open turn instead of the whole session: it keeps the counted transcript per session state and extends it as the state grows, instead of rebuilding the transcript on every call.
Codex code mode asks for the open turn's start on every nested call, and each ask rebuilt every journal batch's transcript records, so a long script's calls grew more expensive as it ran. The answer is unchanged: the same batches count (journal:0 up to the first missing, uncommitted or non-journal batch), the same `turn` entry ends the last turn, and the same last `unavailable` bounds it.
