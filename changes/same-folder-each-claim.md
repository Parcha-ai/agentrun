---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
A follow-up to a run on a command-line harness (Claude Code, Codex, OpenCode, Goose, Cursor, Muse Code, Grok Build) finds its private folder under the same name as the message before it, so Muse Code opens its saved session again and Grok Build names its own folder as it did. The folder is still made new for each message, and a run that cannot be sure of it keeps a numbered folder.
