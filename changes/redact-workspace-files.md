---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
A Mode 2 run's files now leave the runner with no secret the runner holds. What the run's Workspace writes, creates or appends to its Archil disk, into the computer that mounts the run's folder, or as a big write its own process sends in pieces, and what a synced folder's sync lands on the disk, has each held value put as `[redacted]` in each form the redactor finds (as written, JSON-escaped, base64 and base64url, percent-encoded, hex, folded and split by blanks), and the rest of the file is written as it was. A file that is not UTF-8 text and holds a held value is refused in words that name the file. A path, or a synced folder's link, that holds one is refused in words that do not repeat it. `openRunWorkspace` takes the claim's redactor as `redact` for Mode 2 and refuses to open without it.
The Claude transcript a claude-agent session mirrors into the run's journal is now cut the same way as it is written, on a provider key and on a person's login. The kernel exports `cutBody`.
