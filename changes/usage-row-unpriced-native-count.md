---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude Code or Codex run whose cost isn't fully known no longer shows a stray ",;" in its timeline's usage row. When the CLI reports its model requests only as a total, the row read "Cost: $0.2184 known, 4 not priced,; native model request count unavailable". It now reads "Cost: $0.2184 known, 4 not priced; native model request count unavailable". Only the summary text changes; the row's `usage` fields are as before.
