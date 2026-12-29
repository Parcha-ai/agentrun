---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose person words the secret scrubber can't count is never served under a cut that misses them. Before, a count that threw, or one whose cut text would still hold a find, held the person's text whole in place of what it found. So a password inside a message, quoted alone in an answer, matched nothing held and was served. Now:

- A count whose cut text would still hold a find holds each value it found, and the whole text.
- A count refused for a reason that passes (the scrub's 30 s budget, or the first-read worker's deadline) answers the run's timeline, trace, usage, files, rollouts, learning and export reads with 503 `unavailable`, retryable, with `Retry-After: 5`. They used to answer 403 with a browser sign-in reason. The run's view is served withheld instead, so a run's start never reads as failed.
- A scrubber that failed for any other reason (secretlint can't load, a rule threw) withholds the run. The server says so once in an error-level `person_scrub_failed` line and asks no client to retry.
- Nothing failed is kept, so the next read counts again.
- An input whose clean check was refused or failed is withheld for that read and no longer kept as not clean.
- A server's start checks the scrubber once: a `scrubber_check ok=true` line, or an error-level line naming what failed.
