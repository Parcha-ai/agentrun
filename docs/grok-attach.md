# Design note: Grok Build's terminal attached to a grok run

`agentrun grok` opens the stock Grok Build TUI, pinned and unmodified, on a run of the grok harness. The loop and the
tools run in AgentRun. The run's journal holds the conversation, and the terminal, the console and the API read the same
one. [adding-a-terminal.md](adding-a-terminal.md) has the rules every terminal keeps.

## How it works

Grok's TUI can be a client of a "leader", a local program that holds the agent. `agentrun grok` is that leader.

```
Grok TUI  <-- Unix socket, Grok's protocol -->  agentrun grok  <-- one WebSocket, the caller's token -->  the run
```

- **The run's side.** `GET /v2/runs/{run_id}/attach/grok` speaks pi's frames ([pi-attach.md](pi-attach.md)). The hub
  reads them from the run's record (`packages/serve/src/runner/adapters/record-attach.ts`), and the front redacts and
  screens them with pi's rules. The store keeps the session's hand-over under pi's name, so nothing in it changes. A run
  has one harness, and a grok run answers at pi's route as a missing run.
- **The line.** `packages/agentrun/lib/run-line.mjs` dials, reconnects, pauses and wakes. It cuts control characters
  from every string, so nothing a model or a tool says can move the cursor or set the title.
- **The leader.** `packages/agentrun/lib/grok-leader.mjs` turns the frames into Grok's. Each message of the run is a turn
  on screen, whoever sent it. After a reconnect only what is new is drawn.

## The program

Grok is always the exact release the harness runs. The command fetches it from its vendor (`x.ai`) once, checks its
sha256, and keeps it in the user's cache. Another file is refused, and nothing of it is kept or run. AgentRun hosts no
copy. There is no flag for another binary.

It gets a home of its own, an empty folder in the user's cache (not in a shared temp folder), no key, no AgentRun token and none of the person's Grok settings. Updates,
usage reports and remote control are off. Its proxy is a closed port, so it reaches only the command.

## If the command dies

Without its leader, Grok starts an agent of its own on the person's machine. `packages/agentrun/lib/tui-guard.mjs`
stands between them so it can't:

- It holds a line to the command. When the command ends in any way, SIGKILL included, the guard kills Grok, restores the
  terminal and removes the launch's folder.
- Grok starts from a link that is removed at once, so it can't start itself again as a leader.
- The guard holds the leader's socket open too. A Grok that connects after the command died waits, and is killed waiting.
- If the guard alone dies, the command kills Grok.

A test kills the command at each moment and looks for an agent. One case is left: the command and the guard killed in the
same instant, before Grok has connected.

A machine whose administrator sets Grok's sandbox in `/etc/grok/requirements.toml` is refused, because that setting
takes Grok out of its client mode.

## What it does not do

Each is refused in words, or said here.

| In the terminal | What happens |
|---|---|
| `!command`, an image, a file | Refused. Ask the run to run the command in its sandbox. |
| `/new`, `/fork`, another session | Refused: a new conversation is a new run. |
| Model, mode and other settings | Refused: the run decides them. |
| Editing or removing a queued message | Refused: the run already has it. |
| Approving a tool | Done in the console. The terminal stays open and says what waits. |
| A message sent while a tool waits for approval | It declines that tool, with the message as the reason, as anywhere else in AgentRun. The terminal says so. |
| Ctrl+C before a turn's first answer | The turn stops, and Grok puts the message back in its editor. The run keeps the message it was sent. |
| Ctrl+C after a message is sent and before its turn starts | There is no turn to stop. Grok says cancelled, and the run may still do that turn, within its cap. |

One line of Grok's own can mislead. On leaving it can print `Resume this session with: grok --resume RUN`, which does
not open the run: use the `agentrun grok --run` line under it.

Grok's harness is off on a server that serves others until `AGENTRUN_SERVE_HARNESSES` names it, and the terminal is off
with it. A pinned release is there for Linux and macOS, on x64 and arm64.
