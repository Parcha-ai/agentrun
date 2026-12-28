---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Count dense Pi tool results in tokens on large context windows even when the provider reports no input tokens, so dense text is cut to fit the call's limit while plain text stays whole and paused turns cut nothing twice.
