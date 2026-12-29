---
packages: @parcha/agentrun
kind: feature
---
The CLI carries the laptop half of attaching the stock `claude` terminal UI to a `claude-agent` run (`lib/claude-shim.mjs`): a proxy on 127.0.0.1 behind a password made at each start, which answers the TUI's session calls from the run's attach socket and its startup calls with fixed answers, ends TLS for Anthropic's hosts alone with a certificate from a CA made at each start (kept in memory, name-constrained to those hosts), and never forwards anything upstream. Nothing starts it yet: `agentrun claude` comes next.
