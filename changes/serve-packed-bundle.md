---
packages: @parcha/agentrun-serve
kind: feature
---
The published server package holds its JavaScript as one esbuild bundle split into shared chunks, in place of a file per module, so its archive has about a third fewer files (920 in place of 1337). Each export, the bin's target, each worker and process the server starts by path, and each `dist/` file an image built on the package imports (`templates.js`, `harness-install.js`, `adapters.js` and the others `packages/serve/scripts/pack-stage.mjs` names) keeps its path. Declarations, JSON and the console are as before. Code that loaded any other file under `dist/` by its path now finds it inside a chunk: import the package's exports instead.
