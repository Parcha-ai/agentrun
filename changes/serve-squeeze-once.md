---
packages: @parcha/agentrun-serve
kind: fix
---
A long run input or answer in a language with accented letters no longer holds the server for as long while it is checked for held values. The matcher built each view of such a text by normalizing the same short stretches (an accented letter, a curly quote, an emoji) again and again, twice per stretch. It now normalizes each short stretch once per view and reuses the result. Nothing is kept after the view is built, and every view, cut and answer is byte for byte what it was. It keeps at most 4,096 stretches per view, so a text whose stretches never repeat costs what it did. One whole-text check of a 300,000-character text of mixed-language records takes a third to 40% less time: 850-970 ms before and 560-590 ms after, at p50, on one core. Plain ASCII text is unchanged. `node scripts/redact-pass-bench.mjs` in `packages/serve` measures it after a build and prints a hash of everything served, so two builds can be compared.
