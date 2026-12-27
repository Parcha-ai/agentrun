---
packages: @parcha/agentrun-serve
kind: feature
---
A run can sleep and go on by itself. With `AGENTRUN_RUN_WAKES=1` on the server (off by default), the new tool `wake` lets a run set a wake on itself, for a time or for what happens on its pull request, on Claude Code, Codex and Pi. The run ends its turn and reads `completed` with `wake: {trigger_id, why, at}` beside it; when the wake comes, the same run has its next turn, once, under its own spend cap.
- A run has at most 5 wakes, each 60 s or more away and at most 30 days ahead, and needs a spend cap. Stopping, cancelling, archiving or deleting the run ends them, and a wake a person removes stays removed.
- The console shows a run that will wake as Sleeping, with why and when, and a person can remove the wake there.
- With the switch on, a `message_run` trigger also opens a completed run again; off, such a firing still fails with `not_continuable`.
- Connect GitHub asks for `checks: read` and the events `pull_request_review` and `check_run` while the switch is on. An App connected earlier needs both added on GitHub. See [the README](packages/serve/README.md).
