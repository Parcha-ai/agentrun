---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` now ends as soon as the run is stopped or cancelled, and leaves the shell clean. The server already closes an attached Codex session the moment a person's stop or cancel ends its run. Codex only showed "Reconnecting to server…", though, and the CLI waited until the run read as ended, which takes until the run's sandbox is released (40 s or more). The CLI now reads that close as it passes through. It closes the TUI at once and says "run … ended (cancelled)", or "run … ended" while the status still reads otherwise. Codex puts nothing back when a signal ends it, so the shell's prompt used to land on Codex's own screen with the terminal in raw mode. The CLI now saves the terminal's mode before starting Codex and, when a signal ends Codex, puts it back, leaves Codex's screen and turns its keyboard, mouse and paste modes off.
