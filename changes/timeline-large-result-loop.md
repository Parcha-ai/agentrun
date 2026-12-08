---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose tool returned a very large result no longer holds the server's event loop for seconds on each read. Every read of such a run (its view, its Timeline, its spend) rendered the result's row by scrubbing URLs over the whole result, twice: once for the preview, which shows 500 characters, and once for a failure summary that a successful call never shows. With one 20 MB result, each read held the loop for 3.2–3.5 s, and every other request waited, run starts included. The preview now scrubs only as far as it shows, serving the same characters, and the failure words are made only for a call that failed. The same read now holds the loop for 0.35–0.6 s.
