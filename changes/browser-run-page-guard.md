---
packages: @parcha/agentrun-web, @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
The browser page guard checks strings and serialized JSON returned by `run` with `code` only in gate mode. Shadow and warn log only form, size and count without calling the judge. Gate withholds flagged results, limits long results to the checked prefix and reports a failed check as retryable. The script has already run. Check its effects before repeating it. Host notices remain visible even when the result is withheld. A withheld snapshot or read keeps the hold on repeating an interrupted action.

In gate mode, `web_fetch` checks the title and all returned text and links or selected chunks in successive windows. A clean verdict covers only the checked selection. Ranked receipts omit the unchecked page copy.
