---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL: stopping a server with Ctrl+C in its terminal, or with a systemd stop, no longer fails its live Codex and pi panes. That stop signals every process at once, so their CLI ended before the runner began to close, and the run ended failed ("Codex's session ended: app-server exited (0)", "pi's session ended: pi exited (143)"). Now a pane whose CLI ends while its runner closes, or within 2 s of it starting to, is handed back like a shutdown and resumes on the next start. Claude Code and agy panes were not affected. A CLI that ends with no close still fails, in the same words, about 2 s later than before. Deploys of the image were not affected: they signal only PID 1, which stops the server and runner by PID.
