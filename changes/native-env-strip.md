---
packages: @parcha/agentrun-serve
kind: fix
---
A local CLI on the source machine (a native connection's Claude Code or Codex: its session, its check and discovery, a local source's capture) now runs without the secrets serve's launcher holds for AgentRun's tools, computers and other model providers. Before, `nativeEnvironment()` handed back every held secret but AgentRun's own. Only the CLIs' own sign-in keys (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`) are still handed back, so a CLI signed in by key keeps working. A CLI that signs in through other held credentials, such as AWS keys for Bedrock, no longer gets them from serve: sign it in on its own. The console's discover step (`POST /native/discover`) now runs the CLI this way too; before, it ran `claude --version` and `codex --version` with serve's whole environment, AgentRun's settings and held secrets included.
