# Design note: Muse Code's terminal attached to a muse run

`agentrun muse` opens the stock Muse Code TUI, pinned and unmodified, on a run of the muse harness. The loop and the tools
run in AgentRun. The run's journal holds the conversation, and the terminal, the console and the API read the same one.
[adding-a-terminal.md](adding-a-terminal.md) has the rules every terminal keeps.

## How it works

`muse attach` opens a session that another process on the machine hosts. `agentrun muse` is that host.

```
Muse TUI  <-- Unix socket, Muse's session protocol -->  agentrun muse  <-- one WebSocket, the caller's token -->  the run
```

- **The run's side** is the one Grok Build uses ([grok-attach.md](grok-attach.md)): `GET /v2/runs/{run_id}/attach/muse`
  speaks pi's frames, read from the run's record.
- **The line** is shared too: `packages/agentrun/lib/run-line.mjs` dials, reconnects, pauses and wakes, and cuts control
  characters from every string.
- **The host**, `packages/agentrun/lib/muse-host.mjs`, lists the run as a live session in the folder Muse looks in, and
  turns the frames into Muse's. A message sent while a turn goes on waits for its end, as on the harness.

The host says what the pinned release says of itself: its version, build and protocol fingerprints. Muse refuses a host
that says anything else, so a new pin needs these read again.

## The program

Muse is always the exact release the harness runs. The command fetches it from its vendor once, 460 to 566 MB, checks its
sha256, and keeps it in the user's cache. Another file is refused, and nothing of it is kept or run. AgentRun hosts no
copy. There is no flag for another binary.

It gets a home and a config of its own, no key, no AgentRun token and none of the person's Muse settings. Updates, usage
reports and messages between sessions are off. Its provider is `echo`, Muse's own with no model and no sign-in. Its proxy
is a closed port, so it reaches only the command.

Its data folder is under `/tmp`, readable by this user alone, because a socket's path has a short limit. Muse unpacks
about 85 MB there at each start. The folder is removed at the end.

Linux needs `flock` (util-linux): Muse takes a session for a live one only while its host holds a lock on its entry.

## If the command dies

Muse then says the session's host is gone, and refuses a message, a `!command` and `/new`. It starts no agent. It is not
left there either: `packages/agentrun/lib/tui-guard.mjs` ends it at once, restores the terminal and removes the folders.
Muse also runs from a link that is removed at its start, so it can't start itself again. A test kills the command and the
guard at each moment and looks for what is left.

Killed with SIGKILL before Muse has started, the command can leave its own folders, with no conversation in them.

## What it does not do

| In the terminal | What happens |
|---|---|
| `!command`, an image, a file | Refused. Ask the run to run the command in its sandbox. |
| `/new`, `/fork`, another session | Refused: a new conversation is a new run. |
| Model, permissions, `/compact` and other settings | Refused: the run decides them. |
| Editing a queued message | Refused: the run already has it. |
| Approving a tool | Done in the console. The terminal stays open and says what waits. |
| A message sent while a tool waits for approval | It declines that tool, with the message as the reason, as anywhere else in AgentRun. The terminal says so. |
| Esc before the model has said anything | The turn stops. Muse puts the message back in the input line and hides it above; the run keeps it, and the next attach shows it. |
| Esc after a message is sent and before its turn starts | There is no turn to stop. Muse says interrupted, and the run may still do that turn, within its cap. |
| `/exit` or `/quit` while a turn is running | Leaves the terminal, and the turn goes on to its end. |
| Ctrl+C twice while a turn is running | Stops the turn, then leaves the terminal. About half a minute after the last terminal leaves, the run stops and waits; a new message goes on with it. |

Two lines of Muse's own can mislead. At the start it says the session records no usable model: the run's model is in the
status line. On leaving it names `muse attach`: use the `agentrun muse --run` line under it.

Muse's harness is off on a server that serves others until `AGENTRUN_SERVE_HARNESSES` names it, and the terminal is off
with it. A pinned release is there for Linux and macOS, on x64 and arm64.
