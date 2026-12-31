# Design note: the stock `claude` terminal UI attached to a Claude Agent run

Status: steps 1 and 2 (the harness's attach point, the host), 2026-12-21. The Codex design (`docs/codex-attach.md`) is the model: one run
is one session, whatever the client, and every turn goes through the run's one door.

**The rule.** A person's stock `claude` terminal UI is a client of a regular `claude-agent` run. It runs no loop and no
tools of its own. The run's journal holds the conversation; the console, the API and every attached TUI read the same history.

## What the stock TUI needs

The `claude` CLI has a thin-client mode, `claude --cloud <session>`: the UI reads a session's history and live events and
posts the person's turns, while the loop runs elsewhere. A small shim on the person's machine (step 3) answers that
mode's session calls from one WebSocket to the run. What the pinned CLI (2.1.358) does in that mode, checked against a
stand-in session with the CLI's own recorded output:

- It draws an answer line by line from the model's own stream events, as with a local loop, and the whole message takes
  their place once it is there. A server that sends no pieces (see `live` below) has each block drawn once it has ended.
- It shows that the session works, and sends Esc on, once an answer has begun or the person sent a message at rest. So the
  hub says when a turn begins (see `live` below), and the shim gives the TUI the start of an answer: a turn somebody else
  or a wake started, or one of a message sent as the last turn ended, can be stopped from its first moment.
- After an Esc it sends no other on until it has seen that turn end, and the run says so only once the turn is over. So when
  a message typed there waits behind the turn, the shim tells the TUI at once that the turn ended and gives it the start of
  an answer again: the next Esc is that message's. The TUI draws the waiting message at that end, so an answer that is being
  written is drawn as stopped before it; of one that ends whole all the same the rest follows. A message that has no turn
  2 seconds after the stopped one ended is shown at work no longer.
- It shows nothing of an Esc the run refused, and sends no other on. So the shim gives the TUI the refusal's words, an end
  and the start of an answer: the next Esc is of the same thing, the turn or the waiting message. Where the line is lost
  before the run has answered an Esc, the terminal says so once it is back, if a turn runs then or a message waited.
- It draws a call that a page of the session leaves with no result as lost, shows no work, and sends no Esc on. So while a
  turn runs, the shim ends the page before the first call still running, and before one that ran beside it and is done.
  They, and what came after them, go over the stream, where the TUI draws them as they are.
- It takes that sign away when one of its own dialogs (`/help`, `/diff`) closes, and says nothing of it. So while a turn
  works, the shim gives it the start of an answer again every 2 seconds, with nothing in it and nothing sent to the run.
  A turn works from a `live` frame (its start, or a piece of its answer) until its result or the connection's loss: none
  is given between turns, while the run waits on a question or an approval, or once it is paused or has ended. None of
  these is given after Esc either, until the turn ends or the stop is refused, nor while an answer is being written. A call that
  waits for the person while it runs (the browser's hand-over) is part of its turn.
- It draws a tool call only under a name it knows (`Bash(npm test)`); a call to `mcp__hands__bash` draws nothing. The
  shim renames the run's tools for display only. For Write, WebFetch and WebSearch it also builds the native
  `tool_use_result` so the terminal draws the written lines, the page's size and status, and the search summary. Tools
  with no native name keep their line of text followed by the call under the run's name, and any host tool's answer
  (other than Bash and Read) whose first line is a JSON object with `ok: false` is drawn as an error under it. The
  journal and the console keep their real names.
- It draws the person's own prompt as they send it and drops a second copy with the same id. So a client's turn is sent
  back under the client's own id, live and in the history.
- A message with a picture or a file, or too large for the run's connection (1 MiB), is refused in words by the shim
  before it is sent or wakes the run; the terminal stays.
- `!command` stays in the TUI's editor in this mode and is not sent. After `@` it asks the session for suggestions
  (`file_suggestions`, with what follows the `@` as `query`), lists them and completes the name with Tab: the run
  answers with names of its own files (see "The names after `@`" below). `@file` is then sent as plain text, and the agent
  opens the file with its own tools: no file of the person's machine is attached. `/diff` opens Claude Code's list of
  changed files in the run's checkout. Press Enter on a file to see its changed lines. `/model` asks the session
  (`list_models`, `set_model`): the list holds the run's model alone, and another is refused, as the run's model is set at its start. `/context` asks it too
  (`get_context_usage`); after a turn stopped with Esc, or on a new runner, `/context` says to ask again after the next answer. `/compact`, `/mcp` and `/agents` arrive as plain text and the run's side refuses them in words; the shim refuses `/clear`: none
  reaches the agent. Esc is an `interrupt`: it stops the turn running, or, with none running yet, the oldest message sent
  whose turn has not begun.

## Step 1: the attach point (this package)

An adapter made with `attach: true` gives each session `attach(client, door)` (`src/attach.ts`).

- **History from the journal.** On joining, a client is sent the conversation as the Agent SDK's messages, read from the
  transcript the journal keeps (already cut of the run's held values): the main thread's user and assistant lines only
  (a message taken mid-turn as the user message it was, and a prompt a recovery message carried under its submission's
  id, as it went live), the latest 128 KB of them (whole messages; a tool result over 4,000 characters is given as its size only). The latest messages sent live
  follow it unless it holds them, since the journal takes a message a moment after it is sent. No drive needs to run: a
  client that attaches between turns starts nothing. Nothing else reaches a client before its history.
- **Stopped answers.** The CLI's transcript holds no answer that a person stopped while it was written, so the history
  names each one in a field of its own, `stopped` (frames below), from the run's record (the door's `stopped`): the text
  the model had written since its last call or whole message, under the message its turn began with. A turn that wrote
  nothing, or ended any other way, has none, and neither has one whose message the history does not show. The record is
  read from its newest entry back over the root's latest 5,000, so an older stop is not shown (nor the oldest turn of
  those, whose beginning is not among them). A record that cannot be read, or not within 5 seconds, leaves the field out,
  and nothing more of it is read.
- **Live messages.** Each message a drive's CLI emits goes to every client: each turn's user message, whoever sent it
  (the CLI does not echo it, so the harness tells the hub as it sends it), the model's blocks, tool results, and each
  turn's result with no cost of the CLI's own (the run is billed by its own meter). Of the CLI's stream events only the
  text of the main thread's answer goes on, in pieces, to the clients that were attached when the answer began; one that
  joins in its middle is sent it whole. Never a call's input or the model's thinking as it is written, never a
  system message of the CLI's (it names the runner's folders and config; that it summarised the conversation, or
  could not, is said in a notice of the harness's own words), never a sub-agent's message: the sub-agents
  at work are in the list of tasks, beside the background commands. Every joined terminal gets one notice when a
  background sub-agent finishes, fails or is stopped. The terminal shows a foreground agent's end under its call.
  A turn that ends with no
  result from the CLI (a stop, a CLI that could not be started again, a turn that failed before its first message)
  ends for clients in a result of their own (`error_during_execution`, no error text), as the TUI waits for one.
  Stopping a turn also stops agents still working, including those started earlier. The list clears those agents
  before the result, then one notice names up to five and counts the rest. Ask the agent to resume any you still want.
- **A question the session is held on.** A run that asks its person (`ask_person`) usually parks, and the connection
  closes (see "An open terminal and a run with no session"). With a browser open it keeps its session at the question and
  the line stays up. The hub then tells each client the question as a frame of its own (`question` below), and each client
  that joins while it is held. The turn cut at the question ends for clients in a result that is no error
  (`success`, with an empty `result`). The host cuts the turn before it knows whether the run parks, so a parked run's
  cut turn ends that way too.
- **One door.** A client's `user` event is the run's next message through the host's door, the console's own way in,
  under the client's id when that is a UUID no message has (else a new one); its text only (an image or a file names
  the client's machine). A client's turns go one after another, in its order. Its `interrupt` (the host's stop of the
  turn) goes at once, and again once the door has taken the turns it sent before it, so it stops what it typed. Any
  attached client may stop the run's turn, as with Codex. The turns it sends after a stop wait for it. A turn is over for
  clients once its result is sent: a message that comes after it has a turn of its own, and a stop after that message is
  the message's, also while the session is still closing the turn before.
- **Stopping a background command.** `x` on a command in the terminal's list (`/bashes`) is a `stop_task` with the run's
  own number for it, taken through the door's `stopTask`: whoever may stop the turn may, and a person who may not attach
  cannot. It ends that one command as the run's end ends each (TERM, then KILL 3 s later), and a turn in flight goes on.
  A stop asks the model for no turn: it is told once, beside the person's next message, that they stopped the command, or
  reads it in the answer of its own background tools before that. The stop is on the run's record, so a later claim says
  the same. When the command ended by itself first (or ended with a code of its own after the signal), the model is told
  that end as any other, and the terminal reads that it had ended already. For a command the run does not know, the
  terminal gets a refusal. With no `stopTask` on the door it is told to ask the agent to stop the command.
  On a sub-agent in the same list, `x` sends its id to the active CLI through the SDK's `stopTask`, even with no
  command stop on the door. Only a currently listed agent can be stopped this way. The terminal gets an answer
  once the CLI accepts the stop, or the error if it fails. The main conversation can go on.
- **Other control requests.** `get_context_usage` with no `detail` is answered with what the run's CLI says of its
  context (a summary that asks no model), or between turns with what it last said: how full it is, by kind; no names of
  files, tools or servers. Before the first turn, after a stopped one and on a new runner it says to ask again after the
  next answer. With a `detail` (`/memory`) it is refused. `file_suggestions` is answered by the door's `files`, not
  waited for, and refused like the rest where the door has none. `get_workspace_diff` asks the door's `diff` without
  delaying a stop. `list_models` names the run's model alone, and `set_model` is refused. Every
  other control request but `interrupt` and `stop_task` is refused. Each answer goes to the client that asked alone; no frame of a client's is passed
  on to the CLI.
- **No hold of its own.** The host already holds a run between turns while a client is attached. Between turns the CLI
  exits and the run waits; the next turn resumes the CLI from the journal, as any turn does.

## Frames

One JSON object per WebSocket text frame. The host redacts every frame it sends.

Hub to client:
- `{"history": [...], "stopped"?: [...], "open": bool, "again"?: true, "questions"?: true, "truncated"?: true, "error"?: "..."}`: once,
  first. `stopped`: the answers a person stopped, oldest first, each `{"id", "text", "steered"?}`: `id` is the `uuid` the
  history gives the message its turn began with, `steered` those of the messages the turn took while it ran. A client
  draws each at the end of its turn, and may pass the field over. `open`: a turn runs now and its result has not been sent. `again`: this server takes a `user` message sent a
  second time. `questions`: this server tells a held question and checks a message's `question_asked_at`. The latest
  128 KB, `stopped` counted, a tool result past 4,000 characters as its size alone.
- `{"question": {"text", "asked_at"}}`: the session is held on this question, `text` and `asked_at` as the run's read has
  them in `pending`. It can come again for the same question (on joining, and after a message refused for it). A client
  may pass it over.
- `{"message": <SDK message>}`: live, to every client; or a `control_response` to the one client that asked. The result
  of an edit also carries its changed lines, for display alone (no model reads them), live and in the history:
  `tool_use_result._meta["agentrun/editHunks"]`, a list of `{oldStart, oldLines, newStart, newLines, lines}`, each line
  starting `" "`, `"-"` or `"+"`. A patch over 4,000 characters has none. The history takes that one key from the
  transcript line's `mcpMeta`, and nothing else of it.
- `{"live": {"id", "at", "text"}}`: more of the answer the model is writing now: the message's id, its block, and the text
  that follows what was sent of that block. The whole message comes as a `message` after it. A client may pass it over.
- `{"live": {"starts": true}}`: a turn of the main conversation begins, or runs as the client joins (then after the
  history). A client may pass it over.
- `{"ack": A}` or `{"ack": A, "error": {"message", "data"?}}`: the answer to a client's event that carried `ack`.

Client to hub: `{"event": <payload as the TUI posted it>, "ack"?: A, "again"?: true, "question_asked_at"?: string|null}`,
where the payload is a `user` message, a `control_request`, or (later, for the run's asks) a `control_response`.
`question_asked_at`, on a `user` message: the question its words answer, by its `asked_at`, or `null` when the client
had shown none as they were typed. Where the run waits on another question than that, or `null` came and it waits on
one, or a question is named and it waits on none, nothing is written: the error's `data` has `details.reason`
`question_not_pending` and `details.question_asked_at`, and its message says what the run asks. A client that sends no
`question_asked_at` is not checked. The read and the write are two steps: a run that begins to ask between them takes
the words as its answer, as it takes any message then. `again`: the client sent this `user`
message before, under the same `uuid`, and had no answer. If the first was written, nothing is written and the answer
is the first one's; another text or another person under that `uuid` is refused. If it was not written, it is checked
as a first one is, and it does not open a run that has ended.

A run whose start or a message brought a model key of its own is opened again only by a message that brings the next key.
Once such a run has ended, or a stop of it is asked, a client's `user` message is refused and nothing is written: the
error's `data` is the one a message sent with `expect_mode` `steer` gets (`details.reason` is `mode_not_expected`). The
shim keeps the words and sends them as the run's next message once the connection has closed (see "An open terminal and a
run with no session"). Where it still stands 8 seconds later (a long last save, or a computer its owner holds), the shim
sends them then, once, and says what came of it: that the message is in and goes on once the run has stopped, or the
server's reason why it is not. Several go one at a time, in the order they were typed, and none behind one that did not
go in. A message the run took and its stop left unread is in `refused_messages`, and the shim
says so once.

## Step 2: the host (`packages/serve`)

- **The run's front, as Codex's.** The runner opens one front on every `claude-agent` session, as on every Codex one
  (`runner/codex-run-front.ts`): the same session token, the person the server named at the attach bound to each client
  with its proof, the same liveness, send bound and hold. A Claude client's frames go through Claude's screen
  (`runner/claude-run-screen.ts`); Codex's screen is unchanged.
- **Out.** The hub's frames alone, each built again from its own fields. Every message is redacted whole by the
  run's redactor, each one apart, before any is put beside another, and a history is checked whole once more: one a
  held value runs across goes as no history, with an error saying so. A message the redactor leaves no longer JSON, or
  one past 4 MiB, goes in its shape with its words withheld; an answer the client waits on goes as an error under its
  request's id. Only the messages a TUI draws: never a system message (it names the runner's folders) or a stream event.
- **An answer as it is written.** Its text is sent up to a blank, and only as far as what comes next can change nothing of
  how it is redacted (`runner/live-answer.ts`): the last characters are held back, more of them while the beginning of a
  held value stands in the text, and all of a private key block until its end is there. What is held back is never sent
  as a piece: the whole message follows, redacted whole. So of an answer that is stopped or refused the terminal shows
  what was sent by then and no more. An answer with over 64 KB held back is sent whole at its end.
  A stopped answer that a history names is sent to its last letter: a value the run holds stays covered where it joins
  the messages around it, and its end is left out from where one had begun.
- **In.** `{"event", "ack"}`, with `again` when it is `true` and `question_asked_at` when it is a string or `null`, and
  nothing else. Its event is a `user` turn (with an
  ack) or a `control_request`; any other event is refused under its ack, anything else dropped. At most 256 acks of one
  client wait at once, and an ack still waiting, sent again, is dropped.
- **One door.** A client's turn is the console's message (`attachMessage`), with its checks, as the person named at the
  attach. A failure on the server's side (its store, its network) is refused in plain words; the server's own refusals
  keep theirs. The hub answers `interrupt`, `stop_task`, `get_context_usage`, `list_models` and the two reads below, and refuses `set_model`
  and every other control request in words for the person at the terminal.
- **The names after `@`.** The front's door answers `file_suggestions` (`runner/file-names.ts`) with
  `{"suggestions": [{"path": "src/"}, {"path": "src/alpha.ts"}], "cwd": "/workspace"}`: paths from the run's folder, a
  folder's ending in `/`. One fixed, read-only command in the run's computer lists the folder: in a git checkout its
  tracked files and the new ones git doesn't ignore, elsewhere every file but those under `.git` and `node_modules`
  (never `.agentrun/`, the runner's scratch). The list is fetched whole and searched on the runner, so what the person
  typed is never part of a command. An empty query names the top level. Names whose last part begins with the query come
  first, then names that hold it, then names that hold its letters in that order; upper and lower case alike, shorter
  paths first. An answer holds at most 15 names, of a list of at most 50,000 names or 4 MB of the command's output. The
  command has 5 seconds, one listing runs at a time for the run however many terminals are joined, and a list is kept 10
  seconds; while a new one is fetched, the old one answers. It is a look, not work: it starts no computer and no turn,
  writes nothing on the run's timeline, and does not count as use of the run. With no computer there (a run with none, or
  one its first tool call has not made yet), or a listing that fails or takes too long, the answer is an empty list. A
  name with a control character or a line break, or one the run's redactor changes, is left out.
- **Changes with `/diff`.** The door reads Git in the run's folder or its `repo/` checkout (`runner/workspace-diff.ts`).
  It compares staged and unstaged edits with HEAD and includes new files Git does not ignore. When the tree is clean,
  it shows changes committed since the saved `repo/head` or `pr/head`, if present. This uses the same computer and
  redactor as file suggestions. It starts, wakes and extends no computer, sends no message and adds no timeline entry.
  Concurrent requests share one read. Without a checkout or a computer the terminal gets
  `{"diff":null,"noDiffReason":"no-repository"}`; if the command fails, takes over ten seconds or prints too much, the
  reason is `"diff-failed"`, and the terminal asks again.
  At most 200 files and 2,000 lines per file are shown, with 512 KiB for lines in all. The response counts omitted
  files and names files with capped lines or patches too large to show. Above 200 files, the file count in the heading
  is that of all changed files, not only the listed ones. The runner checks each side of a file's diff
  as a whole before trimming it. A private key or a covered value over several lines, whole or
  in part, leaves only the name and counts in the list, with the file marked as restricted; so does anything covered in
  a file with more than 2,000 lines to show. A control character other than a tab is shown as a sign.
- **The route.** `GET /v2/runs/{run_id}/attach/claude` takes a regular `claude-agent` run, with the checks of Codex's
  route and no experiment flag. A run of any other harness is answered there as a missing run, and a `claude-agent`
  run at Codex's route. A run's `pane` still takes `codex` alone: the CLIs a run's TUI attaches to
  (`RUN_ATTACH_CLIS`) are not the CLIs a pane runs.
- **A stopped answer in a terminal that joins later.** The shim draws each of the history's `stopped` answers at the end
  of its turn, its text and then Claude Code's own words for a stop, as it does after an Esc of its own. A terminal draws
  an answer once: one that saw the turn end draws nothing of it when it connects again. Nor is one drawn below what was
  typed: once a message is typed, the answers stopped in turns already on the screen have no place left there.
- **A run with no input.** A `claude-agent` run may start blank: its first turn is its first client's message. A
  message that comes while the run holds for its clients is its next turn, sent under the client's id, never a steer
  into the idle session (the harness steers mid-turn; the hold has no turn to steer).

## An open terminal and a run with no session

A run that waits for a person, was stopped or has ended has no session, so a dial finds none (404). `agentrun claude`
then reads the run once for why, says it in the TUI and stays open. After an end it draws what was said in the run since
the last message the terminal has, read from the run's timeline: the messages sent from elsewhere and the answers, in
order, the last answer whole and one before it up to 2,000 characters. When none of the terminal's messages is there, or
the timeline can't be read, it draws the last answer alone. A later end is drawn the same way. The tool calls of turns
drawn from the timeline are not drawn when the run's history comes later; after an answer drawn alone, what came
before it is drawn then, calls included. At a question, and after
a run that completed or was stopped, the next message typed goes in as `POST /v2/runs/{run_id}/messages` with the
message's own id as its Idempotency-Key, and the terminal dials until the run's session is up. An answer names its
question (`question_asked_at`), and after an end the run is read once more before the message is sent: when the run has
gone on meanwhile, nothing is sent and the terminal says so. The message after an end also names its mode
(`expect_mode` `follow_up`, or `steer` once the run works again), so a run that asks a question by then refuses it
(412), nothing is written, and the terminal says what the run asks. A message sent because a run that is still ending
refused it names no mode once the run has answered that it is at work: a `steer` would be refused at its end.

At a question the run holds its session on, the line stays up and the terminal says that sentence, choices included,
from the `question` frame, once, also after a reconnect; no picker opens while the session is held. When the run then
parks, a question the picker takes opens it. The next message typed is its answer and names it. A message typed
before the sentence was shown is not sent as the answer: it comes back with "your message was not sent" and the
question.

At an approval a message is refused in words. A run that
failed, was cancelled or expired, or that waits at its cap, closes the terminal.

With no session up, a question with choices opens Claude Code's own picker (a `can_use_tool` request for `AskUserQuestion`, which the run never
sees). What is picked, and the person's own words, go in as the message's `answers`; Esc goes back to typing, and so does an
answer the run refused. After a pick the server gave no answer to, the picker opens again, and the same pick is still one
answer. The picker closes when the run goes on without this terminal. It draws no previews: what the agent shows of its
choices stands above it, in the conversation. A question without choices, or two with the same words, are asked in words.

The terminal keeps how the person's own Claude Code looks and types (its theme, `auto` when none is set, editor mode, key
bindings, motion and screen reader settings), and nothing else of its settings: never hooks, a status line, `env`,
permissions, plugins, the login or the model.

## Next steps

3. `agentrun claude [--run ID]`: a regular run, the shim (a loopback proxy with a per-install CA for the TUI's
   session calls alone), and the pinned stock CLI started against it.
4. The run's asks as the TUI's permission dialog. 5. The Claude pane path removed.
