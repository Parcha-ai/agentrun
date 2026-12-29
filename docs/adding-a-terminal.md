# Adding a terminal

This page is the checklist for giving a harness a terminal: `agentrun <tool>` opens the tool's own screen on a person's
machine, while its loop and its tools run in AgentRun. [HARNESS.md](../HARNESS.md) covers the loop. Start here once your
harness passes there and runs on a sandbox.

Codex, Claude Code, pi, Grok Build and Muse Code were built this way. Their design notes are
[codex-attach.md](codex-attach.md), [claude-attach.md](claude-attach.md), [pi-attach.md](pi-attach.md),
[grok-attach.md](grok-attach.md) and [muse-attach.md](muse-attach.md).

Two parts are shared, so a new terminal needs less of its own. A harness whose record the loop keeps needs no hub
(step 1): `packages/serve/src/runner/adapters/record-attach.ts` reads that record as pi's messages. A tool whose screen talks to
a local program needs only that program and a launch: `packages/agentrun/lib/run-line.mjs` is the line to the run, and
`run-tui.mjs` is the whole command around it. It runs the tool in an empty folder that is a git repository of its own,
so a home folder kept in git is never the tool's workspace.

## The rules every terminal keeps

1. **One run is one session, whatever the client.** The terminal, the console and the API read the same history. A new
   conversation is a new run.
2. **The terminal is only a client.** It holds no model key and runs no tool. The harness owns the tool's process.
3. **Every turn goes through one door,** the run's message queue. A turn typed in the terminal is a message like any other.
4. **The journal is the history.** A terminal that joins reads the journal, never the tool's own session files.
5. **Nothing is lost in silence.** What the run can't do is refused in words. What ends or waits says why, and how to go on.

## Before you write code

Answer these about the tool. The answers decide what you build.

| Ask | What you want to find |
|---|---|
| Can its screen run apart from its loop? | A client mode of its own (Codex's app-server, Claude Code's cloud session), or parts you can draw with (pi). If it has neither, stop: this page does not fit it. |
| How does its screen get history? | One call that takes a whole conversation. |
| How does it send a turn, a steer and an Esc? | Three messages you can tell apart. |
| What does it do on its own? | Every setting, file, login, update check, usage report and command it runs on the person's machine. You turn each one off or refuse it. |
| Can an older release open a newer one's conversation? | You need both directions to upgrade and to go back. |

## What you build, in order

Each step can be proved before the next one starts.

| # | Build | Where to look | Done when |
|---|---|---|---|
| 1 | **The hub.** The harness's session gets `attach(client, door)`: history first, then live messages to every client. A client's turn goes to `door`. | `packages/run-adapters-codex/src/attach.ts`, `packages/run-adapters-claude-agent/src/attach.ts`, `packages/serve/src/runner/adapters/pi-attach.ts` | A fake client joins, sees the history, sends a turn and sees its answer. |
| 2 | **The rule for which runs take it.** Add the tool to `RUN_ATTACH_CLIS` and `runAttachCliOf`. | `packages/serve/src/attach-clis.ts` | A run of another harness answers as a missing run. So does one with no sandbox, if the tool needs one (pi does). |
| 3 | **The screen on the server.** A list of what may go out and what may come in. Everything else is dropped or refused. Each message out is rebuilt from known fields and redacted whole. | `packages/serve/src/runner/claude-run-screen.ts`, `pi-run-screen.ts` | A held secret printed by a tool never reaches a client, in history or live. |
| 4 | **The front.** Open it on the run's session, and hand the run's loop its holds: clients, background commands, the idle bound. | `packages/serve/src/runner/run-front-open.ts`, `codex-run-front.ts`, and `attached` in `cli-run-spec.ts` | The run stays open between turns while a client is there, and ends after the last one leaves. |
| 5 | **The command.** `agentrun <tool>`, with `--agent`, `--run`, `--continue`, `--task` and `--max-cost-usd`. Reuse the shared start, wait and end words. | `packages/agentrun/lib/pane.mjs`, `claude.mjs`, `codex.mjs`, `pi.mjs` | With no flags it starts a run and opens the screen, or says the next step. |
| 6 | **The pin.** One exact version of the tool, with a checksum for each platform. The command and the server use the same one. | `packages/agentrun/lib/codex-pin.mjs` | A test fails when the two versions differ. |

A complete hub is not enough. Background commands, their ends and the idle bound live in the run's loop (step 4), and a
terminal can look finished without them. The rows below for each of these catch it.

## Prove it

Run every row on a local server with a Docker sandbox first, then on a real deployment. Use a scripted model for the
rows about timing, and a real model at least once for each section. Write down PASS, FAIL or NOT BUILT for each row, with
the run's id and what you saw. A row you did not run is not a PASS.

Look in three places each time: the terminal, `agentrun runs get RUN_ID`, and the run's timeline.

### Attach, detach, reattach

| Do | You must see |
|---|---|
| Start with no flags, in a plain folder and in a GitHub checkout. | A run starts, or one clear next step. |
| Attach with `--run` in the middle of a turn. | The whole conversation so far, then the live turn. Nothing twice. |
| Attach a second terminal to the same run. | Both show each turn once, whoever typed it. |
| Leave. | The way back is printed. The turn in flight goes on. |
| Attach again within 30 seconds. | The same conversation, with what happened while you were away. |
| Stay away longer. Then attach again with `--continue`. | The run had ended. The command prints its last answer and asks for your next message, then opens the whole conversation with the new turn. |
| Cut the network for 20 seconds with text half typed. | The terminal says it is reconnecting, comes back by itself and keeps the text. What was sent meanwhile is shown once. |
| Cut it for 2 minutes while the run is idle. | The run has ended: the server drops a silent terminal after about a minute, then holds the run 30 seconds. The terminal says so and how to continue it (Codex's stays open: the next message goes on with the run). |
| Attach to a wrong id, a failed run, and a run of another harness. | Each is refused in words. |
| Take the caller's key away while attached. | The terminal closes within seconds. |

### Messages from elsewhere

| Do | You must see |
|---|---|
| Send a message from the API while the terminal is idle, then during a turn. | It shows in the terminal once and is answered once. |
| Type during a turn. | It steers that turn. It is on the timeline once, in order. |
| Paste many lines with quotes and `$(...)`. | It goes in whole, on one Enter. |
| Use each slash command, `!command` and an image. | It works, or it is refused in words. None is dropped in silence, and none quietly starts a new conversation. |

### Esc and stop

| Do | You must see |
|---|---|
| Press Esc in the middle of a turn. | The turn stops. The run does not. The next message is its next turn. |
| Send a message, then press Esc before it is read. | The message runs as the next turn. |
| Press Esc while idle. | Nothing happens. |
| Stop the run from the API or the console. | The terminal says the run was stopped. It stays, and the next message goes on with the run, as in `agentrun claude`; or it closes and prints how to continue it. |

### Approvals

| Do | You must see |
|---|---|
| Set a tool to ask, and have the agent call it with the terminal open. | The terminal stays open and says what waits. The tool has not run. |
| Approve it in the console. | The tool runs once and the terminal shows the result. |
| Deny it. | The agent is told, and the turn goes on. |
| Try to approve from the terminal, or with an API token. | It is refused. Only the owner's sign-in answers an approval. |

### Background commands

Use the run's own `bash_background`, `bash_output`, `bash_input`, `bash_signal` and `bash_list`. Turn the tool's own
background shell off: it would run on the wrong machine and end with the turn.

| Do | You must see |
|---|---|
| Start one and keep talking. | The start returns at once. Later turns run while it does. |
| Read its output, type into it, list it, stop it. | Each works on that command alone. |
| Start three. | Each has its own output. |
| Press Esc during a turn. | The turn stops. The commands go on. |
| Let one end by itself, once between turns and once during a turn. | The agent is told once, without asking: which command, how it ended, its last output. |
| Let one fail. | The same, with its exit code. |
| Close the terminal while one runs, and wait past 30 seconds. | The run stays open for it, up to an hour. Attach again: it is still running, or its end was told. |
| Leave one running with no turns for longer than the idle bound. | The run neither ends nor pauses. |
| Look at the terminal's own list of background work, if it has one. | It matches `bash_list`. |
| Stop the run. | Every command is gone, and nothing is left running or billed. |

### Idle end

For a tool whose terminal goes on with an ended run (Claude Code, Codex, pi). Start the run with no `model_key` and no
sign-in of its own.

| Do | You must see |
|---|---|
| Leave the terminal open with nothing to do for 10 minutes after an answer. | The run reads `completed` and no runner holds it. The terminal stays open and says once that the run ended. |
| Type the next message there. | It is answered once, with the same conversation and the files the run's folder keeps. |
| Leave it again, and send a message from the API. | It is answered once. |

### Idle pause and wake

For every tool. A run of Claude Code, Codex or pi pauses when it was handed a `model_key` or a sign-in, or when its last
turn was stopped with Esc.

| Do | You must see |
|---|---|
| Leave the terminal open with nothing to do for 10 minutes. | The run reads `idle_paused: true` and no runner holds it. The terminal says it is paused and how to wake it. |
| Press Enter in the terminal. | The run wakes with the same conversation and the same files. |
| Pause it again, and send a message from the API. | The message wakes it and is answered. The terminal comes back. |
| Let the terminal reconnect by itself to a paused run. | It stays paused. Only a person's action wakes a run. |

### Restart and version change

| Do | You must see |
|---|---|
| Stop the server gently in the middle of a turn and start it again. | The turn finishes. The terminal reconnects by itself, with nothing lost or doubled. |
| Kill the server in the middle of a tool call. | The turn recovers. The agent is told the call may have run in part. |
| The same, with a background command running and the sandbox lost. | The agent is told its computer was replaced. It does not wait for the lost command. |
| Start a conversation on the last release and continue it on the new one, terminal open. | The same conversation and the same files. |
| Continue it on the last release again. | The same. You need this to go back. |

### Compaction

| Do | You must see |
|---|---|
| Fill the conversation past the model's window. | It compacts by itself. The agent keeps the task and goes on. |
| Attach after that. | The history can be read. |
| Type the tool's own compact command. | It works, or it is refused in words. |

### Keys and secrets

| Do | You must see |
|---|---|
| Read the tool's environment and files on the person's machine. | No model key. The caller's AgentRun token is never handed to the tool. |
| List the sandbox's environment. | No model key and no server secret. |
| Print a held secret from a tool. | `[redacted]` in the terminal, in the history of a new attach, and in the timeline. |
| Send escape codes from the model, a tool and an error. | They are shown as text. They never move the cursor or set the title. |
| Watch what the tool calls from the person's machine. | The AgentRun server alone: no usage report and no update check. |

### Cost and cap

| Do | You must see |
|---|---|
| Compare the run's cost with its model requests. | Each request is booked once, a turn cut by Esc included. The tool's own price is never used. |
| Start a run with no message, and cancel it before its first turn. | It costs $0. |
| Start one with no message, and never attach. | It ends by itself after 2 minutes, at $0. |
| Reach the cap with the terminal open. | The terminal says the run is paused at its cap and prints the command that raises it. |
| Raise the cap and attach again. | The run goes on from where it was. |

## Upgrade the tool, and go back

The tool's version is part of AgentRun. The command runs exactly that version, unless the person names
another copy (`--codex PATH`, `CODEX_BIN`) or their platform has no pinned one. The pinned copy never updates itself.

1. Change the version and the checksum of every platform, in the command and in the server together.
2. Record the tool's messages again and compare them with the last version's. Look for new messages, new commands and
   new background work. Each is allowed, refused or turned off on purpose.
3. Run the harness's tests against the real tool, then every row on this page.
4. Continue a conversation made on the last version, then go back to the last version and continue it there. Fix what
   the older one can't read before you ship.
5. To go back, change the version and checksums to the last ones and release. Conversations need no repair, because step
   4 proved it.

## When the tool can start its own agent

A tool that is a client of a local program may start an agent of its own when that program is gone. Find out: kill the
command with SIGKILL while the tool starts, once it is connected, and in the middle of a turn. No agent may run on the
person's machine in any of them. `packages/agentrun/lib/tui-guard.mjs` ends the tool with the command. Grok Build needs it
for this, and Muse Code has it too. Each has a test that kills the command at each moment.

## Send it

Put the filled-in checklist in the pull request's description, FAIL and NOT BUILT rows included. A terminal ships when every row is a PASS,
or when the row's gap is written in the tool's design note and said in words to the person who meets it.
