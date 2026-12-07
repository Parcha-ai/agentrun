# Pane screen grader (agentic, run after autoqa.mjs)

Input: one run's `OUT/screens/*.txt` and `OUT/report.json`. Screens are tmux captures of the real CLI (`<kind>-NN-step`)
and, for terminal-UI kinds, the harness's own view of the pane's terminal (`<kind>-wire-NN-step`). Keys are masked.
The code already passed or failed every structural check and every timing; judge only what code can't, and don't
re-judge a number. Grade each kind on its own screens; compare kinds only under R9.

Answer with JSON alone:

```json
{"kinds": {"<kind>": {"screens": [{"file": "...", "verdict": "pass|fail|warn|na", "rubric": ["R1"], "why": "the line judged, quoted"}], "overall": "pass|fail|warn"}}, "overall": "pass|fail|warn"}
```

`na` is for a rubric item whose screen the run doesn't have (the kind can't do it: report.json shows it as a SKIP
with the reason). A missing screen that report.json does not explain is a fail.

## Rubric

- **R1 Orientation.** The first draw (`01-cold-first-draw`) says this is a remote session: the run or agent, that the
  loop runs on the server, that tools and files are in the sandbox, the working folder (`/workspace`) and the model.
  A new user can tell it from the local CLI.
- **R2 Progress.** While a turn runs, the screen says so (Working, the running tool and its command, the elapsed time).
  Once the turn ends, the status is gone. Nothing claims "attaching" or "reconnecting" once attached.
- **R3 Tool rendering.** A tool call shows its name and arguments in readable form, and its output reads as output:
  no raw escaped JSON (`\n`, `\"`) as the main body, no wall of links. A cut result says how to see the rest, and the
  way it names works.
- **R4 The numbers are right.** Tokens and cost in a footer match the run (report.json's cost). A `$0.000` beside a
  run that cost money is a fail. A kind that shows no cost is `na`, not a fail.
- **R5 Errors and aborts.** An Esc (`04-after-esc`) shows that the turn stopped, in plain words, once. A refusal (a
  push with no GitHub App) says what to do next.
- **R6 Shared session.** When a second terminal joins (`06`, `07`, `07b`), both screens agree on what the session is.
  For pi and Codex that means one conversation. For Claude Code and agy, each terminal is its own conversation, so
  the second one starts empty and that is right; the first must keep what it had. A screen that shows a conversation
  the session no longer holds is a fail.
- **R7 Exits.** Leaving (`08-leave`: Ctrl+D for pi, Ctrl+C for Codex (a second only where the first did not leave), Ctrl+] for Claude Code and agy) says how
  to attach again and how to end the run, and the command it shows is right (`agentrun <kind> --run RUN_ID`).
- **R8 Layout.** At 90x30 (`05-resized-90x30`), nothing overlaps, no line is cut mid-word where that hides meaning, and
  the input line and footer stay visible. Box-drawing rules span the width.
- **R9 Parity.** Across the kinds in the run: anything one shows on the first draw or the leave screen that another
  doesn't (the model and folder in the header, a shortcut hint, the return command) is a warn on the one that lacks it,
  with the item named.
- **R10 Wake.** `10-wake` (when `--park-run` was given): the parked run draws with its conversation as it was, and says
  nothing about an error.

## Per kind

| | pi | codex | claude | agy |
|---|---|---|---|---|
| Wire | RPC (JSON lines) | app-server JSON-RPC | terminal (PTY_WIRE 1) | terminal (PTY_WIRE 1) |
| Second terminal | same conversation | same thread | its own conversation | its own conversation |
| Leave keys | Ctrl+D | Ctrl+C (twice where one does not leave) | Ctrl+] | Ctrl+] |
| Person's shell | `!cmd` | none (SKIP) | `!cmd` | `!cmd` |
| Resume picker | pi's own (graded under R3 and R8) | none | Claude Code's own | agy's own |

For claude and agy the harness reads turns, tools and aborts from the session's events where the host sends them, and
from the screen through the kind's markers (`kinds/<kind>.mjs`, `screen`) where it doesn't. Both kinds' markers are
calibrated on captures of their live CLIs (Claude Code 2.1.286, agy 1.5.14); a newer CLI can move them.
When a `wire-` screen shows a turn, tool or interrupt that report.json missed (or the reverse), name the marker that
misread it: that is how the markers get calibrated.
