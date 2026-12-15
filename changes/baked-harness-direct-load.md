---
packages: @parcha/agentrun-serve
kind: fix
---
Serve loads verified Claude Code and Codex installs directly from the image. Startup removes old data links even when the image is refused. Permission refusals now distinguish writable files and directories from unsafe ancestors. If a volume rewrite already damaged the image, stop older writers and wait for `harness_links_clean` for each harness before starting one fresh container. While `harness_links_pending` appears, another mount can repeat the damage. Rolling back recreates links on first use.
