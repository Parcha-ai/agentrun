# Design note: pi's terminal UI attached to a pi run

Status: the host (the route, the runner, the run's front and its pi screen), 2026-12-21. The Codex and Claude designs
(`docs/codex-attach.md`, `docs/claude-attach.md`) are the model: one run is one session, whatever the client, and every
turn goes through the run's one door.

**The rule.** A person's pi terminal UI is a client of a regular pi run whose computer is a sandbox. It runs no loop and
no tools of its own. The run's journal holds the conversation; the console, the API and every attached terminal read
the same history.

## Starting a run

`agentrun pi --agent AGENT_ID` starts a new run of a Pi agent with a sandbox. Without `--agent`, the choice depends on where you run it.

- On AgentRun cloud, `AGENTRUN_PI_AGENT` takes precedence. Otherwise the CLI uses your workspace Pi agent, creating it on a sandbox with `agent-model/particle-1` if needed.
- On another server, in a checkout with a GitHub origin, the CLI uses the Pi agent bound to that repository. If no agent is bound, it creates one with a sandbox. If only other harnesses are bound, name a Pi agent with `--agent`.
- Elsewhere the CLI uses `AGENTRUN_PI_AGENT` if set, then the agent named `pi`.

## Terminal commands

Type `/` at the start of a message to see Pi's command list. Tab completes the selection and Enter runs it.
Esc closes the list. Once it is closed, each Esc stops one thing as described below.

- `/help` explains the terminal and `/hotkeys` lists its shortcuts.
- `/copy` copies the last answer to your local clipboard.
- `/session` shows the run ID, the model when known and the command to reattach.
- `/quit` leaves the terminal while the run continues.

These commands stay in the terminal. Each runs only when the line is that word alone (`/exit` is `/quit`); a line with
more on it goes to the run as a message. It cannot show Pi's changelog. Paths and unrecognized prompt names go to the run as typed.

## A person's `!command`

Type `!git status` to run Git in the run's sandbox. Pi shows the command while it runs and a preview of its output
when it ends. Ctrl+O expands the saved output. A failed command shows its exit code. The command and output are
visible to everyone who can read the timeline and go to the model at its next request. They start no turn.
Pi refuses `!!command` because this terminal cannot hide the output from the model.

The run needs a sandbox with bash granted. Personal computers and computers kept between runs are excluded.
Each command passes the same caller and text checks as a message, then the spending limit check and the run's bash gate.
A command doesn't begin once the run's limit is used up: the line stays in the editor. When the run pauses at its
limit the terminal closes and names the command that raises it; attach again after that.
A refusal adds nothing to the timeline or the model's conversation. A command already running goes on.

A command that redaction would change, or that needs approval, stays in the editor with a reason. The same
applies while the run is paused, reconnecting or over. A command cannot wake the run.

Up to four commands per terminal can run at once. They share the run's bash environment, folder, network policy,
execution limit and computer meter. Ending the run interrupts the command. Leaving the terminal lets it finish.
A runner that finds an unfinished command reports the interruption without running it again.

The terminal sends `user_shell` with a command and a client ID. With no turn or waiting message, Esc sends
`abort_shell` for the newest running command on that connection. Both require an ack. The requester learns the
record ID from `shell_started` and gets `shell_result` even if the journal write is waiting behind a tool call.
Every terminal sees one `bashExecution` message with that ID in history or a live `message_end`. The requester
uses the ID to avoid drawing it twice.

The run cuts the output before shortening it. A durable Pi write holds the same `<user_shell_command>` record as
Codex and supplies the timeline's `user_shell` call and result. It lands immediately at rest or at a safe turn
boundary. Aborting a turn leaves a waiting write in place. It stays out of the message queue. The up arrow
recalls commands typed in this terminal, including refused commands. Results from the server add nothing to
that history. After a disconnect the terminal names any command whose result is still missing when it reconnects.

## Which pi runs take a terminal

pi is the default harness, so only a pi run whose computer is a sandbox takes one. Its computer is read as its claim
reads it: the revision's `computer`, else its `place`, else the place its launch resolved. One function decides it,
`runAttachCliOf` in `packages/serve/src/attach-clis.ts`, and every place that asks reads it: the run's create (a blank
start), its runner (the front's listening socket handed to the run's process, and its hand-over), its spec (the front),
and the attach route.

A pi run on no computer, or on a desktop, phone, browser or embedded device, takes none: no front is opened and no
socket handed down; `GET /v2/runs/{run_id}/attach/pi` answers it as it answers a run that takes no terminal (as a
missing run); and a start with no input, no trigger and no file is refused 422 at `input.content`. Codex and
claude-agent runs are unchanged.

## What a client sees

The frames are Claude's envelope with pi's own shapes inside; the hub's header says each one
(`packages/serve/src/runner/adapters/pi-attach.ts`). Once, first: `{history, open, model?, truncated?, error?}`, the
conversation's user, assistant and tool result messages from the journal. Then, live to every client, pi's events:
`agent_start`, `message_end`, `tool_execution_start`, `tool_execution_end`, `queue_update` and `agent_settled`; and
`background`, the run's background commands (below).

In both history and live `message_end` events, the hub keeps the `user` role, including on record-backed runs.
For a trigger (including a wake) or the server, the hub adds `origin: "trigger"` or `origin: "server"` from the
host's input entry. It sends no other attribution details. Older clients can ignore the field. A person's message
and a message sent with an API key have no such field.
While a message waits for its turn, `queue_update` shows it without its origin.

When the frame's `error` says the conversation could not be read, `agentrun pi` attaches again by itself, up to three
times in a row, with what is on the screen left there, and only then says so.

`agentrun pi` shows the full text of these inputs in dim type under "agentrun: this came in through a trigger:"
or "agentrun: the server wrote this:". They stay out of the person's message boxes and up-arrow history.
They never confirm delivery of a person's message with the same words.

While a pi assistant answer is being written (`pi.live`), its text blocks stream ahead as
`{live: {id, at, text}}` deltas (never thinking or tool input), cleared
with `{live: {id, clear: true}}` on retry, reset, or settle without a final message, and replaced by the whole redacted
message at `message_end`. A client that joins mid-answer is sent, right after its
`history`, each text block's text so far as one piece, then the same pieces as every other client; the front screens
them from the start of each block. If the answer ends before that history is read, the client is sent the whole message
alone. A client whose waiting frames pass the hub's bound while its history is read is told the conversation could not be
read, and is sent no more pieces of the answer being written. An answer already under way when the hub starts (a run
another runner took up) is not streamed. Record-backed runs (Grok, Muse) send
no `{live}` frames.

## The door

- `prompt`, `steer` and `follow_up`, each with an ack, are the run's next message through the console's own way in
  (`attachMessage`), with its checks, as the person the attach named. The run decides when it goes in: between turns it
  is the next turn, during one it steers it. One client's turns go one after another, in its order.
- `abort`, which Esc in the terminal sends, stops the run's turn. Any attached client may send it. The turn
  ends interrupted, and the run holds for its clients: the next message is its next turn. A message sent while the turn
  ran and not read yet runs after it, as a turn of its own. An Esc that comes before a message's turn has begun, with no
  other turn running, stops that message: the model is not asked for it, and the next message is sent with its words.
  The terminal sends one `abort` for a message it has just sent and whose turn it has not seen begin. A message stopped
  like that reads "Operation aborted" beneath, live and in the history. When neither a turn nor a message remains, Esc can stop a command as described above.
- A sandbox pi run may start blank: it waits for its first terminal (120 s), and that terminal's first message is its
  first turn. Between turns it holds while a client is attached, and 30 s past the last one.

## The front's pi screen

The run's front (`runner/codex-run-front.ts`) screens each pi client with the rules in `runner/pi-run-screen.ts`, read
by the same code as Claude's (`runner/claude-run-screen.ts`, whose rules are unchanged).

- **Out.** The hub's frames alone (`history`, `message`, `ack`, and `live`), each built again from its own fields. Only the events above, and only user,
  assistant, tool result and bash execution messages. Every message is redacted whole by the run's redactor, each one apart, and a
  history is checked whole once more: one a held value runs across goes as no history, with an error saying so. Live
  answer pieces pass through `liveAnswer` (`runner/live-answer.ts`) per client, answer and text block so held values and
  partial secret shapes are redacted or held back before sending, and dropped on clear or answer end. A message the
  redactor leaves no longer JSON, or a live frame past 4 MiB, goes in its shape with its words withheld,
  keeping only `type`, `role`, `toolCallId`, `toolName`, `id`, `stopReason` and `isError`.
- **In.** `{event, ack}` alone. A turn needs an ack and is its text alone (else refused: the run takes text alone from a
  terminal) of at most 20,000 characters, the door's own bound. `abort` goes with or without an ack. Shell commands and their stops carry IDs as described above. Any other command
  reaches the hub as its name alone. At most 256 acks of one client wait at once, and an ack still waiting, sent again,
  is dropped.

## What is refused, in words

- A new conversation (`new_session`, `fork`, `switch_session` and pi's other session commands): a new run.
- `set_model`, `compact`, the raw `bash` RPC and other unsupported commands: the run decides these itself.
- An image, or any field beside the text: the run takes text alone from a terminal.
- A turn past 20,000 characters, and one past 256 still waiting.

## Background commands

The run's loop looks after them as it does for a Codex or Claude Code run.

- **Its end is told once.** When a command the agent started ends, the run sends the agent a message: which command, how
  it ended and its last output. It steers the turn in flight, or is the next turn. A `bash_output` or `bash_list` answer
  that already said so is enough. The text goes in through pi's own steer and journal, since a pi run keeps its own
  record.
- **It holds the run.** A run with a command going stays open after its last terminal leaves, for up to an hour.
- **The terminal counts them.** Every client is sent `{type: "background", tasks: [{task_id, description}]}` when the
  list changes, and after its history when there are any. The footer shows how many. `bash_list` has the details.

## Idle pause

A sandbox pi run with nothing to do for 10 minutes, a terminal open or not yet left, gives up its runner and reads
`idle_paused: true`. A command going keeps it from pausing.

- `agentrun pi` stays open and says "paused, press Enter to wake it". Enter wakes the run with the same conversation.
  Text typed there is sent once the run is back.
- Esc takes a message that still waits for the run back into the editor, unsent, once no turn and no sent message is
  left to stop; a wake already begun goes on.
- A message from the console, the API or a trigger wakes it too.
- So does a wake the run set on itself, while its read says `takes_wakes: true` (its last turn completed).
- A terminal that reconnects by itself does not wake it. Only a person's action does.
- A turn stopped with Esc before the pause does not come back. pi's session reads such a turn as still open on each
  later claim, so the run remembers that it has paused once (`attached.pausedOnce`) and settles that turn.
- A run that ended (`completed`) while the terminal was away, or one waiting on a person's question, keeps `agentrun pi`
  open too: the next message typed there goes through `POST /v2/runs/{run_id}/messages` with an `Idempotency-Key` and
  rejoins once the session is back. A single line typed while reconnecting waits and goes in once the run is back (or
  goes back to the editor if the run is waiting on a question or an approval).

If a run ends or pauses again between reads while the terminal stays parked, a new final answer appears once
under the dim line "agentrun: the run went on meanwhile and answered:". An answer to a message sent here
appears without that line.

## Coming back to a question

A terminal that opens on a run with a pending question draws the conversation first and the question below it. With a
session, the conversation is the run's `history` frame. With none, `agentrun pi` reads the run's timeline
(`GET /v2/runs/{run_id}/timeline`, which wakes nothing and starts no turn): the person's messages, the model's answers
and one line per tool call, from its newest 500 rows, with a line when older ones are left out. It is cut of control
characters as a frame is, and the history that comes once the question is answered replaces it. The question waits for
the history or the timeline for one read's limit (5 s) at most; a timeline that can't be read by then leaves the question with a line saying so.
A terminal already open when the question comes keeps its screen.

## The up arrow

After a conversation is drawn, the up arrow gives the person's messages of it, newest first, as in pi's own terminal.
What was typed in this terminal and is not among them stays newer. None stands twice. From a timeline, a message long
enough for the timeline to cut it is left out until the history gives it whole.
