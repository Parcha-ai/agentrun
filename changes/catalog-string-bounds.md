---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A catalog tool with a string pattern and a length limit could prevent the entire OpenAI Responses request from compiling. On strict or implicitly strict requests, Pi and Codex now offer the length limit without the pattern for that field. The original schema still applies when the tool is called.
