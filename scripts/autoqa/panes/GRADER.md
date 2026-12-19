# Pane screen grader (agentic, run after autoqa.mjs)

Read one run's `OUT/screens/*.txt` and `OUT/report.json`. Screens are tmux captures of the real Codex CLI
(`codex-NN-step`). Keys are masked. The code grades the structural checks and timings.
Use this rubric for the remaining visual checks.

Answer with JSON alone:

```json
{"kinds": {"codex": {"screens": [{"file": "...", "verdict": "pass|fail|warn|na", "rubric": ["R1"], "why": "the line judged, quoted"}], "overall": "pass|fail|warn"}}, "overall": "pass|fail|warn"}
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
  Both terminals should show the same Codex thread. A stale conversation on either screen is a fail.
- **R7 Exits.** Leave with Ctrl+C (`08-leave`). Press it again only if the CLI is still running. The exit text should
  show how to attach again (`agentrun codex --run RUN_ID`) and how to end the run.
- **R8 Layout.** At 90x30 (`05-resized-90x30`), nothing overlaps, no line is cut mid-word where that hides meaning, and
  the input line and footer stay visible. Box-drawing rules span the width.
- **R10 Wake.** `10-wake` (when `--park-run` was given): the parked run draws with its conversation as it was, and says
  nothing about an error.
