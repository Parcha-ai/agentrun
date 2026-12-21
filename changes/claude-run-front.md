---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
A `claude-agent` run takes the stock Claude Code terminal UI as a client of its own session, as a Codex run takes Codex's: the runner opens the run's front for it, and `GET /v2/runs/{run_id}/attach/claude` attaches to it with the checks of Codex's route and no experiment flag. Each turn typed there is the run's next message through the run's one door, as the person the attach named, and Esc stops the run's turn. Such a run may start with no input: it waits for its first terminal, as a Codex run does. A native job on either harness is refused blank, as its source's own session runs it, with no terminal to wait for.
- A terminal is sent the conversation and each live message, each one redacted whole by the run's redactor before any is put beside another; never a system message or a stream event. One the redactor leaves unreadable goes in its shape with its words withheld.
- A turn the server fails on is refused to its terminal in plain words; the server's own refusals keep theirs. So is a stop that fails, a `!command`'s check that fails, and a turn or check a run's own process could not carry to its runner.
- A message that comes while a run holds for its terminals is the run's next turn on every harness, never a steer into the idle session.
- A message that comes while a turn's end reads the run's cap, before any hold, is the run's next turn (or its steer's answer is waited on, a steer still being placed included), on every harness: never left for the run's end to refuse, nor a turn the end does not wait on. A stop or a lost claim meanwhile ends the run, and no turn is sent after the stop.
- An Esc sent while its own turn is still held back stops that turn once it is taken, and only then: when the run refuses the turn, no second stop goes out to a turn another terminal started meanwhile. A failure after which the turn may still have reached the run is no refusal: its second stop goes.
- A run's `pane` still takes `codex` alone.
