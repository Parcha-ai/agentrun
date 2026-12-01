---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A run's model requests now carry no secret the runner holds. Every request body a session's model proxy forwards (pi and its tiers, claude-agent and codex on a provider key or gateway, opencode, goose, workflow model nodes and an SDK run's compile ask) has each value the runner's redactor holds put as `[redacted]` before it is admitted, measured or sent: as written, JSON-escaped, base64 and base64url, percent-encoded, hex, folded and split by blanks, in every string value and object name, and a held number. The rest of the body is sent as it was, as valid JSON. A host cut that fails refuses the request unsent. `ModelPort` and `ModelProxyHooks` take the cut as `cutRequest`.
A runner that holds secrets but whose redactor holds none of them (each one shorter than 8 characters) now refuses each claim, and the run fails in words that say why, where it ran with nothing cut before. Give the runner its secrets in full, or remove the short ones.
