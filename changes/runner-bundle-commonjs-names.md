---
packages: @parcha/agentrun-serve
kind: fix
---
The image's runners reach Archil again. In the runner's bundle, a third-party CommonJS module that code loads by `import()` was split into a chunk that exported only its default, so `const { Agent } = await import("undici")` read undefined. Every Archil call a runner made failed with "o is not a constructor": a run's folder on its disk, the exec spill sweep, and a pane's instructions on the workspace disk. No pane or run could start on the image. Each such module now loads as Node loads it, with its `module.exports` as the default and its own names beside it (undici's `Agent` and `fetch`, photon's functions). The published package was never affected: it does not carry the bundle. Images from 0.1.0-beta.415 on were.
