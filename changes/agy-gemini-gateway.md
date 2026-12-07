---
packages: @parcha/agentrun, @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: feature
---
A built-in `agy` harness runs Antigravity's CLI (1.5.14, pinned) on Gemini models of the server's model gateway, Gemini 4 Neon by default. Its owner installs it with `agentrun harness install agy`. Each agy process gets a Gemini model proxy of its own, which books every request against the run's cap. The proxy offers the model AgentRun's tools alone, never agy's own (with none left, function calling is off), and refuses hosted tools, provider-fetched parts and cached contexts. The recipe refuses agy's own tools, starts it in a fresh folder, turns its update check off and sends its other traffic to a dead proxy. agy is off on a server that serves others until `AGENTRUN_SERVE_HARNESSES` names it.
- The kernel's model proxy matches a route whose path holds a colon (Gemini's `models/<model>:generateContent`), and a route may forward to another upstream path (`ProxyRoute.upstreamPath`).
