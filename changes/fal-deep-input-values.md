---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job whose input nests a value thousands of levels deep (a body of a few kB can) is no longer answered 500 "Maximum call stack size exceeded". `POST /v2/fal/quote` and the fal tool's pricer answer it unpriceable, or held at its worst case where estimates are on, in words that show at most 200 characters of a value and name one too deeply nested to write by its kind; such a value matches no option a rate table lists. A job whose input can't be written as JSON at all is refused as the caller's input before anything is held, sent or charged.
