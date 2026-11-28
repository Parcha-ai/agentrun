---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (`hold_tui: "codex"`): the runner starts a held Codex TUI's sandbox as soon as the claim's inputs are placed, instead of waiting for the run's process to start and ask for it. The process's first ask takes the computer already being made: each phase said so far is replayed to it in order, later ones are forwarded, and the ask's stop also stops the making. This happens only on a run's first claim, only with the runner's `AGENTRUN_EXPERIMENTAL_CODEX_TUI` switch on, and only for an unrefused Codex hold on a sandbox, never for a moved project.
- Failure behavior: a making that fails fails the process's ask in its own words, as before. A computer the process never asks for is let go at the claim's release. An ask that names a computer turned off by an earlier claim (which a first claim's journal cannot hold) makes its own computer, which releases the early one.
