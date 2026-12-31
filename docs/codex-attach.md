# Design note: the Codex TUI attached to a Codex-harness run

Status: accepted, 2026-12-18. This page replaces the pane path (`runner/pane-loop.ts`, `codex-attach.ts`,
`codex-front.ts`, `codex-upstream.ts`) for Codex. Pi, Claude Code and agy panes are out of scope.

**The rule.** One run is one session, whatever the client (the Codex TUI, the console, MCP). It has one durable
history: the run's journal. Every client starts, attaches to, or continues the same run, and reads the same history.

## What already holds for a Codex-harness run

`@parcha/agentrun-harness-codex` keeps a run's Codex thread in the run's journal: a `codex.thread` record and one
`rollout:<thread>` record per rollout line (`src/rollout.ts`). Each drive rebuilds `CODEX_HOME` from those records, starts
`codex app-server` and calls `thread/resume`. Each submission becomes `turn/start` (or `turn/steer` mid-turn), its
intent durable first. So a follow-up from the console or the API (`POST /v2/runs/{id}/messages`) already continues the
same thread. Status, cost, timeline and console come from that path. What is missing is a second client on the live
app-server.

## Decisions

1. **The harness owns app-server, and the session owns the attach point.** The drive spawns and talks to app-server as
   it does today, over stdio. Clients never get a connection to it. The adapter session holds a `CodexAttachHub`. A
   client (the host's WebSocket to the TUI) joins the hub, and the hub talks to whichever drive is live. The hub keeps
   the session's clients across drives, so an app-server restart or a new drive is a relink and the TUI does not see it.
   An attached session's app-server is the drive's own, on the one config the harness writes for every drive: the shared
   `shell_environment_policy` (core variables, less `HARNESS_*` and `*TOKEN*`), Codex's own shell off, and the model key
   the drive mints for its proxy in its environment. A client cannot write config (`config/*` writes are refused).
2. **Every turn has one door.** A client's `turn/start` and `turn/steer` are never forwarded raw. The hub hands their
   text to the host's door (the run's message queue, the same one the console posts to), under the client's
   `clientUserMessageId` (a fresh id when the session already holds that one). The host sends it to the session as a
   follow-up, and the drive places the submission (durable) before it calls `turn/start` itself. The hub answers the
   client's `turn/start` with that turn once the drive has started it, or with an error once no turn will (the turn
   failed or stopped, the session closed); a turn recovered after a crash answers the clients whose submissions it
   carries. So the harness drives every turn. No turn is "observed": recovery after a crash sees a placed submission
   and an intent for every effect, exactly as for a console turn.
3. **One run, one thread.** `thread/start` and `thread/fork` are refused ("a new conversation is a new run").
   `thread/resume` and `thread/read` name the run's thread, whatever id the client sent. `thread/list` answers that
   thread whatever the client filters on, so `codex resume --last` finds it. A list of sub-agents holds the
   run's sub-agents and never the run's own thread (a TUI that finds its own thread there stops sending prompts); a
   client can read and follow a sub-agent's thread, and a turn, correction or stop sent to one is refused.
   `turn/interrupt` is the host's interrupt of the run's turn (the console's stop-turn); while sub-agents work it is
   Codex's own, of the main thread alone, and they work on. A `turn/interrupt` that names no turn, with none running yet,
   stops the oldest message sent whose turn has not begun. A `turn/steer` or `turn/interrupt` naming a turn that is not running is
   refused, so a late correction never starts work of its own. `hooks/list` and `plugin/installed` are answered with none, since the
   run's hooks and plugins are the session's. A short list of read-only methods (models, config, account, skills)
   passes. Every other method is refused.
   **A question to the person** (`ask_person`) ends the turn by the harness's own interrupt. A turn that ended at
   one is told to clients as completed, live and read back, and a read-back gives the call as the agent's message with
   the question and its choices. That holds whichever call of the turn came last: the host says which turns it cut at
   their question, and the run's log keeps that, and keeps a stop, which reads as interrupted.
   **Live**, a run that parks on the question closes its session, and `agentrun codex` says the question in its own
   line. A run that holds its session on it (a browser is open) closes nothing, so the hub tells the question as the
   agent's message, to the clients that heard the turn end, less those a read's answer has given it since, and to any
   still resuming. A client whose read is still under way is told too, so it can get it twice under one id. That message is marked
   (`agentrunAsked`): should the session close later, `agentrun codex` asks for the answer without saying the question
   again.
4. **Notifications fan out; requests stay with the harness.** Every app-server notification goes to every client
   that has resumed the run's thread or started a turn, as app-server sends a connection only the threads it
   subscribed to, so the TUI streams each turn, whoever sent it. App-server's own requests (dynamic tool calls,
   approvals) are answered by the harness's existing rules, never by a client. With built-ins on (step 2 below), an
   approval the rules leave open becomes the run's ask, answerable from any client. The host applies the run's redactor
   to what it sends a client, as it does to the session's live events: notifications come as Codex wrote them, and only
   the host holds the run's secrets.
5. **Hold and attach without a turn.** While a client is attached, a drive whose inbox is empty keeps app-server up and
   waits for the next submission instead of exiting. It lets go when the last client has been gone for a grace period
   (default 30 s), or near the invocation's deadline, after which the hub relinks the next drive. A client that
   attaches to an idle session starts a drive with no turn: it rebuilds the home from the journal, resumes the thread
   and holds. That drive runs nothing and tells nothing: a call a stopped turn left unstarted is neither run nor answered for an attach, and a drive that has such calls takes no turn. The next submission, a client's or a plain send, goes to a drive of its own, which settles them first (runs what it can, tells the rest), so the call's outcome is the same whether or not a client attached. A fresh thread is given its rollout at once (an `other` item, which Codex keeps out of the model's input),
   so the client can resume it before the first turn.
6. **Detach and reattach.** Detaching drops a client and nothing else. A turn in flight goes on and is journaled. A
   client that reattaches, to the same drive or a later one, resumes the run's thread and sees every turn: its own, the
   console's and MCP's.
7. **Cost is the run's.** Every model request of a client's turn goes through the drive's model proxy and the session's
   booking hooks (`io.models`), the same as any turn. There is no second meter.

## The host: serve and `agentrun codex` (step 2)

- **Idle pause.** A held run with nothing to do for 10 minutes (no turn, no `!command` or background command running,
  no message waiting) parks and releases its claim, terminal open or not (`idle-pause.ts`): it holds no runner's slot,
  its computer is kept as for any park, and it still reads `working`/`idle`, with `idle_paused: true` and no
  `claim`. A host that ends a run no runner holds must read `idle_paused` first. Its clients' sockets close (1000, "the run is
  paused"). A message wakes it, and so does an attach that sends `AgentRun-Wake: 1`, which the CLI sends only for a
  person's own action (starting the command, Enter, a typed turn): a reconnect or a status read wakes nothing. A wake
  the run set on itself wakes it too while its read says `takes_wakes: true`: its last turn completed and nobody
  stopped it. After a stop that wake waits for the person's next turn. A run
  whose agent uses `checkout: pull_request` does not pause, since that checkout is fetched anew by each claim. Claude
  Code's TUI is held and paused the same way ([claude-attach.md](claude-attach.md)).

- **The front.** For a Codex-harness run, the runner makes the adapter with `attach` and opens a WebSocket front for
  the session (`runner/codex-run-front.ts`): a token of 32 random bytes, checked in constant time, handed over sealed
  under the run's claim (`store.agentAttaches`), as a pane's is. A runner that runs each run in a process of its own
  makes the front's listening socket itself and hands it down, so the address in the hand-over is the runner's. The
  front answers the session's account, MCP status and skills itself, cuts `initialize` and `config/read` to what a
  client may know, sends only thread, turn, item, model and error notifications, and passes everything through the
  run's redactor. Its `config/read` answer says the folder the client asks about is trusted, so the TUI opens on its
  composer, not on a folder-trust dialog whose "Trust" would write the session's config (`config/batchWrite`, which no
  client may send). The run's own config still keeps its folder untrusted. A person's `!command` (`thread/shellCommand`) is the front's own, as a pane's front answers it. It is taken only
  by a run with a computer and bash granted, held to the checks a turn of theirs is (`attachCheck`, the message check's host asked about its text among them), refused if the run's cut changed it, put to the run's own gate as a model bash call, run in the run's computer through the run's own exec, told the client
  in Codex's notifications for one (a turn holding one `commandExecution` item, source `userShell`), and its record
  (`<user_shell_command>`) goes into the run's thread for the model's next turn, cut by the run's redactor. A run with
  no computer, or a command its checks refuse, runs nothing, and the command's output says why.
- **Spending limit.** On a run or in a pane, a `!command` stops before execution if the run is waiting at its
  spending limit or has already spent it. The command output explains why. Raise the limit with
  `agentrun runs raise-cap RUN_ID --max-cost-usd N` and send the command again in the same terminal.
  A refusal uses no bash quota and adds nothing to the timeline or the model's conversation. Esc can stop a
  command waiting for the ledger to open. A command already running finishes as usual.
- **The attach route.** `GET /v2/runs/{run_id}/attach/codex` takes a regular Codex-harness run (no `pane`, the harness
  `codex`), with the checks of a message to the run: the caller's workspace, on an open-egress run a token that may
  send it messages, and a harness the server offers. A run on another harness, or one that ended, gets the same refusal
  as before, and so does a pane run while panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI`) are off. The route serves
  Codex-harness runs with no experiment flag. An open attach is checked again every 2 s: once the caller's key is
  revoked, or the run is over, the socket closes.
- **A long thread.** All of a thread's answer is redacted before the client sees any, so it is kept short: in it, the
  output of a command or a tool call past 4,000 characters is given as its size, and so are the oldest once 32 KB of
  outputs are shown. The thread itself, what the model reads and what is sent live stay whole. A frame over 16,384
  characters is redacted in a worker, and what follows it to that client waits, in order.
- **Streamed text.** A client is sent the pieces of an item (its deltas, a terminal's stdin) only when it was sent the
  item's start; one that joins in the middle of an item, a TUI that reconnects, gets that item whole at its end,
  redacted whole. Each piece is joined to what came before it and redacted on the joined text, less a tail as long as
  the widest spelling of a held value, so a value split across pieces never reaches a client that streams the item.
  The window slides: what was sent is dropped, so a long stream costs linear time and bounded memory. What is held
  back goes before the item's end. An MCP tool's progress message is redacted whole, as every frame is.
- **The door.** A client's turn is the run's next message, written the way the console writes one (the same checks and
  the same row), under the client's id, so the hub answers its `turn/start`. It passes a message's guards
  (`message-guards.ts`): its harness offered, written in its agent's delete turn, and cut of what the run holds.
  On a run with a model key of its own, a turn sent once the run has ended, or a stop of it is asked, is refused and
  nothing is written: the next message, sent to the run with its key, goes on with it.
  `agentrun codex` keeps such a turn's words and sends them as that next message (see "`agentrun codex`" below).
- **The hold.** A regular run ends after its turn. While a client is attached, the run holds between turns instead, and
  takes the next message as its next turn, with no cap on how long, as on a laptop. The front pings each client and
  drops one it has not heard from for 60 s (a laptop shut mid-session), as the computer's attach does, and one that
  leaves more than 8 MiB of what it is sent unread. It stops holding 30 s after the last client leaves, and then ends
  as any run does; a message opens it again. A run started with no input waits up to 120 s for its first client's
  message, and ends stopped if none comes.
- **`agentrun codex`.** Each start creates a new regular run of the agent (its input `--task`, else none) and attaches
  the TUI through the route; a task run that ends before the TUI attaches is said with its answer and link.
  `--run RUN_ID` attaches to a run already started, and `--continue` to the one last open in the folder; one that ended
  takes its next message first, typed in the shell or given as `--task`, since its session is gone until a message
  opens it again. There is no pane and no joining.
  A turn the run refuses because it has ended (`details.reason` is `mode_not_expected`) is not told to Codex as
  refused: its request stays open, and once the connection has closed its words go to the run as its next message
  (`POST /runs/{run_id}/messages`), once, under Codex's own id for them (`clientUserMessageId`, the `Idempotency-Key`).
  The terminal stays open for it at a stopped run too. Where the connection is still up 8 seconds after the refusal (a
  long last save, or a computer its owner holds), or has dropped while the run still reads as at work, the words go
  then, once, and the terminal says that they are in and go on after the end. Several go each once, in the order typed.
  Each says how it may be taken (`expect_mode`): `follow_up`, then `steer` where the run is at work by then. A run that
  waits for an answer by then refuses both, and the message goes back into Codex's box, never sent as the answer. A run
  still ending takes no steer, so there a message behind another waits: it is sent again in rounds (after 5 seconds,
  20, then each minute), each under a key of its own, and a last time once the run reads as ended or its session is
  back. One the run does not take goes back into the box with the server's sentence. Those behind it go back too, and
  none is tried again by itself. Codex sends what it queued itself once it is back on the run.

## Carry-over from the pane path (later steps, same shape)

- **exec-server in the box.** The TUI expects Codex's own shell and `apply_patch`. An attach session runs the harness
  with built-ins on. Its `environments.toml` names a loopback WebSocket that relays to `codex exec-server --listen stdio`
  in the run's box, made on the first command and released when idle (today's `codex-attach.ts` relay, moved behind
  the session machine). Each command and patch is journaled from `item/*` as a call, its intent durable before the
  approval is accepted (the harness's existing `BuiltinCalls` path), so the timeline shows them. The TUI's `!command`
  and `command/exec` run in the box the same way.
- **Jail and Landlock.** app-server runs on the runner, as today, under the pane jail: its install readable, its home
  and folder writable, only its proxy and relay ports reachable, none of the runner's environment. The jail becomes the
  `confine` prefix the local machine already takes, so the same `agentrun-jail` binary and Landlock rules wrap the
  harness's app-server instead of the pane's.
- **Model key.** Unchanged: app-server holds only the drive's proxy key. The provider credential stays in the proxy.

## Rollout

No flag and no second path. The adapter's `attach` option is the seam a host turns on: serve sets it for every
Codex-harness run once its front lands, and the Codex pane path is then removed, not kept beside it. Order: (1) this
hub, the hold and the one door, in the harness; (2) serve's front, hand-over and attach route for Codex-harness runs,
and `agentrun codex` creating a regular run, switching Codex outright; (3) built-ins through exec-server with the jail;
(4) delete the Codex pane path, right behind (2).
