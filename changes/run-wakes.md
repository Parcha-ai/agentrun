---
packages: @parcha/agentrun-serve
kind: feature
---
A run can sleep and go on by itself. With `AGENTRUN_RUN_WAKES=1` on the server (off by default), an agent with the new tool `wake` can say "wake me in an hour" and end its turn; when the time comes, the same run goes on, under its own spend cap. It works on Claude Code, Codex and Pi, and for a time, a schedule or its pull request.
- The console shows such a run as Sleeping, with why and until when, and a person can remove the wake there.
- With the switch on, a `message_run` trigger also opens a completed run again; off, such a firing still fails with `not_continuable`.
- For pull requests, a GitHub App connected before the switch was on needs `checks: read` and the events `pull_request_review` and `check_run` added on GitHub. See [the README](packages/serve/README.md).
