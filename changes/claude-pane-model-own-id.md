---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude Code pane on an OpenRouter-named Anthropic model now runs as that model. The pinned Claude Code read `anthropic/claude-opus-5.5` as its Opus 5 entry, because the dot ends its match. Its header said "Opus 5", and it asked at Opus 5's default effort (high) and with Opus 5's settings, where Opus 5.5's default is medium. Sonnet 5.5 was read as Sonnet 5 the same way. The pane now writes Claude Code's `modelOverrides` setting, which maps Claude Code's own id (`claude-opus-5-5`) to the route's id. Claude Code then shows "Opus 5.5" and uses that model's defaults. Each request still carries the route's id, so pricing and routing are unchanged. A model already named by Claude Code's own id, or one that isn't Anthropic's, gets no mapping.
