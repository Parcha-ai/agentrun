---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose computer's provider answered its start with its own server's error now says `<provider> answered with an error on its side. Try again, or pick another place in Settings.` instead of `<provider> couldn't be reached. …`. "Answered" means a 5xx status the error carries, or the first `answered <status>` in its words, other than a gateway's 502, 503 or 504, a proxy's 520 to 527 or 530, or a 598 or 599. Only a start already tried again is reworded: which starts are tried again is unchanged, and the run's error is still `computer_unavailable`, retryable, reason `unreached`. A provider that wasn't reached still says `couldn't be reached`: no answer in time, a socket that didn't open, one of those gateway or proxy statuses, or such words before the status in its message. One class change: an error whose words alone say `ENETUNREACH` now reads as not reached, as the same code already did.
