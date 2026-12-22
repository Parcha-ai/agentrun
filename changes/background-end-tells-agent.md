---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun
kind: feature
---
A Claude or Codex run is told when a background command it started has ended. The runner writes one short message with the process id, its command, how it ended, how long it ran and the last 2 KB of its output (marked as output from the box, and cut of secrets like any tool result), and the model gets it between turns, at its next step, or right after its turn, so it need not poll. It is told once, and not at all when it already read the end from `bash_output`, `bash_signal` or `bash_list`. The look is one process listing every 5 seconds, only while a background process runs. The attached terminal draws this message, and the runner's own "Continue." nudge, as a notice from AgentRun instead of a prompt you typed. The Codex terminal counts it as a warning in its footer and shows the words in its Warnings view (F2).

A Claude or Codex run whose last terminal closed or dropped now stays held, for at most 60 minutes, while a background command it started still runs, so the command keeps going and a terminal can attach again and find it. A run that a message woke, with no terminal, is held for such a command for at most 60 minutes after its last turn. The answer to the start says this limit. A run with a background command running never pauses as idle. An end that cannot be told, because the run is at its cap, holds the run for 30 seconds at most. With no such command the run still ends 30 seconds after the last terminal. The two tools say so when they leave a run open, with the command that stops it now.

The Claude terminal's list of background commands (`/bashes`) is filled: the runner sends the commands alive after every attach (an empty list too) and again when one starts, ends or is stopped. Its `x` key, which stops a command by id, is refused in words ("ask the agent to stop it").

An attached Claude or Codex terminal is shown "Paused at the run's cap." when the run pauses at its cap, and "The run's cap stopped this request." when no raise would send it, with none of the engine's figures. The run's record, its API read and what the model reads keep the engine's words.

A Claude Code turn is no longer lost when a deploy's stop signal ends the CLI: the harness starts it again from the run's log however long the turn has run, up to 3 times. Before, where the host set no time limit, it assumed 5 minutes and failed any turn older than 4.

A terminal that attaches to a Codex run in the seconds in which its idle app-server is being closed waits for the next one, instead of the error "codex app-server exited (code 0)".

A long Claude Code session on a model with a 200,000-token window is now compacted by the CLI at about 167,000 tokens. Before, it never was: tool results came back empty once the window was nearly full, and the turn failed.

A terminal that attaches to a run with a long conversation no longer stops the run. The conversation was redacted on the run's only event loop, for up to a minute, and a run silent that long is ended. It is now redacted in a worker, for both tools, with the messages after it kept in order. If the worker fails, the words are withheld. The Claude terminal's history is the latest 128 KB (was 4 MB), and a tool result over 4,000 characters is shown there as its size. In the Codex terminal's history the same goes for the output of a command or a tool, and for the oldest outputs once 32 KB of them are shown.
