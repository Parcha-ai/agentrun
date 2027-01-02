# @parcha/agentrun-harness-codex

Codex as an AgentRun harness: a DSL `agent` node runs on Codex through `@parcha/agentrun-kernel`, durable in AgentRun's
own store, with the host's tools as its only tools.

```ts
import { createHarnessRunner } from "@parcha/agentrun-kernel";
import { codexAdapter } from "@parcha/agentrun-harness-codex";

const runNode = createHarnessRunner(
  codexAdapter({
    model: "gpt-6-luna",
    provider: { origin: "https://api.openai.com", credential: () => process.env.OPENAI_API_KEY! },
    sessionsDir: "/var/lib/my-host/codex-sessions",
  }),
  { store, tools },
);
```

- **Codex's own sub-agents, by option.** `subagents: { maxThreads }` lets the model start Codex's own sub-agents, at
  most `maxThreads` at once (Codex's own default when that is left out); how deep they nest is Codex's to say. Left
  out, there are none: the model is offered no tool for them. Each has the host's tools and works on the session's
  model. Its requests go through the same model proxy, so a host's cap counts them with the main thread's, and its
  calls go through the same gate, so one that needs approval waits for it. A stop ends every sub-agent with the
  turn, and so does the main thread's turn when it fails or its answer is cut at the output limit: a sub-agent's call
  that still waits then is not run. A session keeps them after a restart: their history is restored, and the main thread is told which were cut off
  and can go on with them; none starts again by itself (`test/children-real.test.mjs`).
  In `packages/serve` the run's setting turns them on, and its tool settings, not the definition's `tools` alone, decide
  on the web tools and the browser ([Subagents](../serve/README.md#subagents)).
- **The host's tools only.** Codex's app-server runs with its built-in tools off: no shell, no file edits, no web, no
  images, and no sub-agents unless `subagents` turns them on (above).
  Codex's sandbox stays read-only for those built-ins, and its message describing that sandbox
  is not sent, so the model is never told its files are read-only while the host's tools write them
  (`test/developer-messages.test.mjs`). A classic model is offered exactly the host's tools (and the runner's
  `submit`); a code-mode model is offered code mode's `exec` and `wait`, whose runtime has no Node modules, no process and no network, and
  reaches the host's tools by their own names, as nested calls of the script it writes. A nested call of a computer tool
  answers the tool's value as JSON text, its images' data in it, for the script to `JSON.parse`; any other tool answers
  its words and a line saying how many images it returned were not sent, since in code mode an image reaches a script only
  as text (`test/code-mode-images-taken.test.mjs`). Codex's runtime takes no
  binding of ours, so a computer run offers `computer_op` (`{op, args}`: apps, shell, files, processes, raw input)
  beside the computer's tools, and a script calls it as a nested call like any other, held to the run's gate. The proxy passes `exec` and
  `wait` and drops the user-input tools Codex lists beside them, and its sub-agent tools too
  unless `subagents` is on; it keeps parallel tool calls off for a
  code-mode request. One script is live at a time: while one that yielded still runs, `exec` stays offered (the tools open
  the request, so a change there loses the provider's cache of all of it), and a script the model writes then reaches Codex
  as one that calls nothing and says to `wait` (`test/held-script-real.test.mjs`); after three in a row the model is offered
  `wait` alone until the script ends. A
  nested call has an id of Codex's own (`exec-<uuid>`) that no line of the rollout carries and that names no `exec`, so
  the session ties it to the one live script: the `exec` the proxy's latest answer carried (read before Codex has that
  part of the answer) or that the rollout shows unfinished. Where two are live (one answer's two `exec`s), Codex's log on
  app-server's stderr says which: it names the cell of each nested call, and of each `exec` once that yields or ends. A
  `never` tool's call waits for its `exec`'s line to be in the log, and where its script cannot be told it is declined,
  never run, in words that name the open script and say to end it with `wait` first
  (`test/code-mode-open-script.test.mjs`). `test/tool-off.test.mjs` runs the pinned binary
  against a scripted model that calls every built-in, and checks that nothing runs, writes or spawns;
  `test/code-mode-never.test.mjs` runs a `never` tool from code mode, from a script that yielded, and from a second
  script a model wrote while the first ran. After a crash the harness's note about the interrupted turn reaches the model
  once, as a developer message injected on the recovery resume (Codex ignores new developer instructions on resume, and every
  turn opens with `thread/resume`), and the resumed turn's user input is the user's own words or `Continue.`. A thread started in place of
  an earlier one is given the conversation so far first, once, as a note in a user message (`contextNote`). A code-mode
  host that goes silent on a script (no answer a minute past the script's yield, or Codex's own words that it gave up on
  it) ends the script, not the run: app-server is started anew as after its death, the thread is resumed, and the model is
  told that the script did not finish and which of its calls are on record; none is made again. A second silence in the
  same turn fails it (`test/code-mode-silent-host.test.mjs`).
- **The model behind a proxy.** Codex talks to a model proxy on the loopback interface with a key of its session's own;
  it never holds the provider key. The proxy forwards `POST /v1/responses` only, fixes the model, stores nothing at the
  provider, drops any tool that is not the session's, and asks the runner before every paid request, so the turn cap and
  the host's budget hold. Each response's usage comes back to the runner.
- **A held network, when asked.** With `provider.egress: { jail }` (the path of `agentrun-jail`; Linux 6.7 or newer),
  Codex and everything it starts can connect to that proxy and to nothing else: no other host or port, no UDP or DNS,
  nothing listening. The session's tools still work, as the host's process runs them. A jail that can't hold this ends the
  turn with `model_login_egress`, and Codex never starts without it. Without `egress`, Codex is on the host's network.
- **Web search, when asked.** The one exception to the above: `webSearch: "live"` sets `web_search = "live"` in Codex's
  config; the proxy then passes exactly the hosted tool Codex sends for it (`{ type: "web_search", external_web_access:
  true }`, recorded in `test/fixtures/responses-request-web-search-live.json`) and refuses any other web search tool.
  Each search a response ran (`tool_usage.web_search.num_requests`) is added to its price at OpenAI's $0.01 a call; a
  model with no known search price books an unknown cost. A request that offers web search has no input bound, so a cap
  treats its input as unknown.
- **Remote MCP tools are host tools.** Codex refuses a dynamic tool named `mcp` or `mcp__*` at `thread/start`, so a
  host tool named `mcp__<server>__<tool>` reaches Codex as `mcp_<server>__<tool>`; the session maps the name back for
  the host's gate and its events. Two tools that would reach Codex by one name are refused when the session is checked.
- **A private machine.** A session runs in its own directories. Its working directory is the host's workspace when the
  host names one (`io.cwd`, where the host's file tools write, an untrusted project to Codex), and otherwise an empty
  directory of the session's. Codex keeps nothing there, and takes no instructions from an `AGENTS.md` in it
  (`test/developer-messages.test.mjs`). Codex's environment is an allowlist (`PATH`, `LANG`, `TZ`, its own homes and the proxy key); nothing else of the host's
  reaches it, and its process group ends with the session.
- **The code-mode host, jailed when the script jail is.** A code-mode model's scripts run in Codex's own
  `codex-code-mode-host`, which Codex looks for first at `codex-resources/codex-code-mode-host` in its package. No
  setting names another host. `installHostWrapper(codexPath)` (`@parcha/agentrun-harness-codex/host-jail`) writes a
  wrapper there. The wrapper runs the package's real host (`bin/codex-code-mode-host`) under `agentrun-jail`, with no
  environment, no_new_privs, Landlock to the host alone, the script seccomp filter with one AF_UNIX socketpair, and
  `--group-leader-ok --unix-pairs --threads-hard-ok --memory 2 TiB --data 1.5 GiB --cpu 86400 --threads 8192 --hold-stops`. With the last, a stop signal
  sent to every process of a machine (some platforms send it) doesn't end the host in the middle of a script. The adapter checks the
  wrapper against `CODE_MODE_HOST_WRAPPER_SHA256` and the real host against `CODE_MODE_HOST_SHA256`. `codeModeHostJail`
  defaults to the process's `AGENTRUN_SCRIPT_JAIL` (and `AGENTRUN_SCRIPT_JAIL_PATH`), and the adapter tells the wrapper
  the setting through `AGENTRUN_CODE_MODE_HOST_JAIL`:
  - required: a code-mode model's session opens only when the wrapper is in place, the jail is there, and the run user (the adapter's process's uid, which Codex and its host run as) can't change Codex, the wrapper, the real host or the jail: none is its own, none is writable by it, and neither is any folder above them up to `/` (a sticky folder aside). One of its own passes only in a walled run: every mount of its file system is read-only, and the process holds no capability and has `no_new_privs`, so it can't rename, change or remount it. Each is walked link by link (`walkBeyond`), so a link or a folder link anywhere on the way is held to the same rule, and the adapter tells the wrapper the real jail and the real host the walks end at (`AGENTRUN_CODE_MODE_HOST_JAIL`, `AGENTRUN_CODE_MODE_HOST_PATH`), which it execs: a name retargeted after the check is never followed. Under required, Codex is hashed and started by its real path too. Otherwise the run user could swap the wrapper between the adapter's check and Codex's start. Any other case is refused in words before Codex starts. A Codex the run user could change runs no code-mode model: the adapter says so once when it is made, and each code-mode session is refused in words before Codex starts. Each refusal throws `CodexHostJailNotInstalled` (code `CODEX_HOST_JAIL_NOT_INSTALLED`), its words naming why, so a run that ends on one reads as the runner's install to fix. Its classic models still run, the wrapper (if there) told no jail. The pin check still runs it (`--version`): Codex and all it starts run as the adapter's process's uid, the run user's, so a swapped Codex runs nothing the run user can't already. So a runner whose runs share its own uid runs Codex's classic models with the jail required, and its code-mode models only from a root-owned install (a bake). With Codex out of reach, a classic model's session opens without the wrapper or the jail.
  - off: the host runs as Codex starts it, and `log` says so once.
- **A state seed, copied in.** Codex creates and migrates five SQLite databases in an empty `CODEX_HOME` before it answers
  `initialize`. `makeStateSeed({ command, version, sha256, root })` makes them afresh: a seed already in `<root>/<version>`
  is removed first, never taken, since its stamp proves only that someone wrote it; one another make puts there while
  this one runs is removed too, and this make's own put in its place. The pinned binary answers
  `initialize` in an empty home, with an environment that holds no key, no auth and no proxy setting. Each database
  passes `PRAGMA integrity_check` and is compacted with `VACUUM INTO`, so no `-wal` or `-shm` file is kept, and a make
  whose databases hold any row but the ones the binary writes itself (state-seed.ts `STATE_SEED_ROWS`), any trigger
  but the binary's own (`STATE_SEED_TRIGGERS`), or any view, is refused. The files
  and a stamp (Codex's version, the binary's sha256, each file's sha256) are left read-only under `<root>/<version>`.
  The server's runner runs the binary for its make, and for its check's `--version`, as itself, so it first walks the
  path with `walkBeyondOthers(path)`. Every entry must be root's or the runner's, in a folder that neither its group
  nor other users may write unless the folder is sticky, and the binary must be writable by neither. When the walk fails,
  the runner runs nothing of that Codex and makes no seed, and says why in one line.
  `codexAdapter({ stateSeed: { root, owner } })` gives each session a copy: new files of its own, mode 0600, written
  into its `CODEX_HOME`, never linked. The session uses the seed only if `readStateSeed` finds the folder and files
  owned by `owner`, nothing writable by group or others, no link, each file a regular file with one name, exactly the
  five files and the stamp, the stamp
  naming this binary, and every file's hash matching. Anything else gives a session today's start, where Codex makes
  its own databases, with one log line. A seed is shared by every run after the one that reads it, so a session in a
  process of `owner`'s own uid (or one that can't name its uid) is given none: it could rewrite it. The server's runner
  makes one at every start when each run runs as a user of its own, beside its claims: it removes its Codex version's
  seed on the data before its first claim, so a run it claims before the new one is there starts without one. A start
  whose runs run as its own user removes that seed and makes none. A data folder shared by runners of both kinds at
  once is not a boundary: the runs of the one whose runs run as its own user can write the seed the other's runs read,
  as they can already write the installs under `<data>/harnesses` those runs load. `makeStateSeed({ ..., signal })`
  stops a make under way.
- **The host's skills, and no others.** `codexAdapter({ skills: [{ name, files }] })`: Codex lists each skill to the model
  by its name and description, and the model reads its `SKILL.md` and the files it names with `read_skill_file` (it has
  no shell). The skills are written into the session's `CODEX_HOME` at the start of every drive, where Codex lists a
  user's skills even in a turn with its built-ins off (it lists none from a working directory's `.agents/skills` there).
  Codex's bundled skills (imagegen, openai-docs, skill-creator, skill-installer, ...) are off in every session, with
  skills or without. The skills are checked when the adapter is made, by `skillProblems` of `@parcha/agentrun-kernel`,
  the Claude adapter's check: a lowercase name, a `SKILL.md` whose front matter names it and describes it, plain
  relative paths, 1 MiB in all. Codex itself skips a skill with no front matter or no description and lists one under
  its front matter's name, so each of those is refused here instead.
- **Clients on the live session (`attach`).** `codexAdapter({ attach: { graceMs } })` gives each session
  `attach(client, door)`: a client (a person's Codex TUI, on the host's socket) joins the session's live app-server.
  The session keeps one Codex thread, and a client never gets its own connection. Its `turn/start` and `turn/steer`
  go through the host's `door.submit(text, id)` (the run's own message queue), under the client's message id. The
  drive places each one and starts the Codex turn itself, so a client's turn is journaled, recovered and booked like
  any other. A message mid-turn is the run's steer (`AdapterSession.steer`): the session writes it to its log, and the
  turn in flight places it once its tool calls in flight are in and sends Codex `turn/steer` before their results go
  back, so the model has it at its next step, in the same turn (in code mode, at the script's yield). One Codex refuses
  because its turn had just ended runs before the session's turn ends; one that comes between turns is a turn of its
  own; a stop drops one still unplaced. One that comes while an answer streams stops that answer, and Codex asks again
  with it. The host's own words (a server's `origin`: a background command ended) stop none: they wait for the answer's
  end, and go in while a call runs or before its result goes back, else as a turn of their own at the turn's end.
  `turn/interrupt` is `door.interrupt()`. `thread/start` and `thread/fork` are refused. `thread/resume`,
  `thread/read` and `thread/list` name the run's thread (a list of sub-agents names the run's own, and is empty
  with them off), so `codex resume --last`
  finds it. `hooks/list` and `plugin/installed` are answered with none: the run's hooks and plugins are the
  session's. A few read-only methods pass, and every other method is refused. A client that has resumed the thread
  (or started a turn) gets every app-server notification, and app-server's requests stay the harness's to answer.
  While a client is attached, and for `graceMs` (default 30 s) after the last one leaves, the session holds
  app-server between turns. A client that attaches to an idle session starts a drive with no turn: the drive rebuilds
  the thread from the session's records and holds (`test/attach.test.mjs`; design in `docs/codex-attach.md`).

**Tool schemas.** Codex sanitizes the schema its model is given (measured on the pinned binary, recorded in `test/fixtures/schema-column.json`). The adapter refuses, when a session is checked, the shapes Codex drops or retypes (a tuple `items`, `prefixItems`, `patternProperties`, `if`/`then`/`else`, a non-scalar or untyped non-string `enum`/`const`, a boolean `items`, constraints inside `allOf`), naming the tool, the JSON pointer and the keyword. The keywords Codex only strips (bounds, patterns, formats, titles, defaults, examples) are listed in the tool's description, so the model still reads them; the tool's own server checks its arguments, as on any harness. `propertyNames`, `contains` (with `minContains` and `maxContains`), `dependentRequired` and `not` Codex drops whole, keeping the node's type: they are listed in the description with their value written out, and the adapter checks each call to such a tool against the original schema before it runs, so a call that breaks one is answered with an error and never run. Two shapes Codex would change, it is offered in a form of the same meaning that it carries unchanged: an array with no `items` (which Codex makes an array of strings) is given `items: {}`, and a position with no `type` and none of `anyOf`, `oneOf`, `allOf`, `$ref`, `enum` or `const` (which Codex forwards as `{}`, losing its description, or types from its keywords: `maximum` a number, `format` a string, `properties` an object) is given every JSON type. Only Codex's copy changes; the check and each call use the host's schema. A schema object reused in two places is described at its first path.

The adapter is pinned to Codex 0.180.0. `@openai/codex` is the host's: an exact optional peer dependency, never shipped
here (`npm install --save-exact @openai/codex@0.180.0`). `codexAdapter()` checks the binary against the pins when it is
made and throws `CodexNotInstalled` or `CodexPinMismatch` before any run starts. `CODEX_BIN` names another path to the
same build.

Code this package copies from another project is listed in `vendor/durable-harness/UPSTREAM.json` and credited in
`NOTICE`.
