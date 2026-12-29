---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
In an attached Codex pane, the model now gets the record of a person's `!command` even when the cut falls on an emoji. The record keeps the first 10,000 characters of the command's output. When the cut split an emoji, the record ended in half a character, and Codex's app-server dropped the whole record without answering, so the model's next turn never learned the command had run. The cut now falls before an emoji it would split, and that emoji is counted with the characters not kept. Every message the attach connection writes to its app-server (a person's request, an answer to app-server's own request, a record) is also made well formed first, as the Codex harness's own messages are: a lone surrogate becomes U+FFFD. `@parcha/agentrun-harness-codex` exports `wellFormed`, the repair it applies to its own messages, for a host that writes to an app-server of its own.
