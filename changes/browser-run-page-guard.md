---
packages: @parcha/agentrun-web, @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
The browser page guard covers strings and serialized JSON returned by `run` with `code`. In gate mode it withholds flagged results, limits long results to the checked prefix and reports a failed check as retryable. The script has already run. Check its effects before repeating it. Host notices remain visible even when the result is withheld.
