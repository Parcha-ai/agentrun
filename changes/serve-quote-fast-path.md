---
packages: @parcha/agentrun-serve
kind: fix
---
A long run input or answer with quoted or JSON-like stretches (a pasted document, escaped line breaks, quotes inside the text) holds the server for less time while it is checked for held values. The matcher's joined views read a text's strings and the runs between them one character at a time, making an object for each character, and the views cut their text into a new piece at every accented word. They now read those stretches by character code and keep an accented Latin letter's squeezed form with the ASCII text around it. Every view, cut and answer is byte for byte what it was. Checking a run input of 300,000 characters of mixed-language records with quoted stretches takes about a quarter less time (p50 590 ms before, 431 ms after; served as an answer, 434 to 313 ms), and a text with no quotes about 30% less. Plain ASCII text is unchanged. `node scripts/redact-pass-bench.mjs` in `packages/serve` compares two builds.
