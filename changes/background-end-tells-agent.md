---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun
kind: feature
---
A Claude or Codex run is told when a background command it started has ended. The runner writes one short message with the process id, its command, how it ended, how long it ran and the last 2 KB of its output (marked as output from the box, and cut of secrets like any tool result), and the model gets it between turns, at its next step, or right after its turn, so it need not poll. It is told once, and not at all when it already read the end from `bash_output`, `bash_signal` or `bash_list`. The look is one process listing every 5 seconds, only while a background process runs. The attached terminal draws this message, and the runner's own "Continue." nudge, as a notice from AgentRun instead of a prompt you typed.

A Claude or Codex run whose last terminal closed or dropped now stays held, for at most 60 minutes, while a background command it started still runs, so the command keeps going and a terminal can attach again and find it. An end that cannot be told, because the run is at its cap, holds the run for 30 seconds at most. With no such command the run still ends 30 seconds after the last terminal. The two tools say so when they leave a run open, with the command that stops it now.

The Claude terminal's list of background commands (`/bashes`) is filled: the runner sends the commands alive after every attach (an empty list too) and again when one starts, ends or is stopped. Its `x` key, which stops a command by id, is refused in words ("ask the agent to stop it").

An attached Claude or Codex terminal is shown "Paused at the run's cap." when the run pauses at its cap, and "The run's cap stopped this request." when no raise would send it, with none of the engine's figures. The run's record, its API read and what the model reads keep the engine's words.
