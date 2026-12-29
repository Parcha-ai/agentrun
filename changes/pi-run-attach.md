---
packages: @parcha/agentrun-serve
kind: feature
---
A pi run whose computer is a sandbox takes pi's terminal UI as a client of its own session, as a codex run takes Codex's and a claude-agent run takes Claude Code's: the runner opens the run's front for it, and `GET /v2/runs/{run_id}/attach/pi` attaches to it with the checks of those routes. Each turn typed there is the run's next message through the run's one door, as the person the attach named, and Esc in the terminal stops the turn: the run holds for its terminals, and the next message is its next turn. Such a run may start with no input: it waits for its first terminal. See `docs/pi-attach.md`.
- Only a pi run on a sandbox: one on no computer, or on any other kind, opens no front, its attach is answered as a missing run's, and a blank start of it is still refused at `input.content`.
- A terminal is sent the conversation and pi's live events, each message redacted whole by the run's redactor before any is put beside another. A message the redactor leaves unreadable, or a live frame past 4 MiB, goes in its shape with its words withheld.
- A terminal's turn is its text alone, at most 20,000 characters, and at most 256 of one terminal's wait for an answer at once. A new conversation, a model change, a `!command` and every other command are refused in words.
- The front's screen rules are data: Claude Code's are unchanged, and pi's are read by the same code.
