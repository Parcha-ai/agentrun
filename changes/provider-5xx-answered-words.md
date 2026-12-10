---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose computer's provider answered its start with its own server's error (a 500, a 501, or a 5xx past 504) now says `<provider> answered with an error on its side. Try again, or pick another place in Settings.` instead of `<provider> couldn't be reached. …`. Nothing else changes: the start is tried again as before, and the run's error is still `computer_unavailable`, retryable, reason `unreached`. A provider that wasn't reached still says `couldn't be reached`: no answer in time, a socket that didn't open, or a gateway's 502, 503 or 504.
