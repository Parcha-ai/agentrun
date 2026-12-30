# The OpenCode harness (inside AgentRun Server)

OpenCode as an AgentRun harness: AgentRun Server runs a revision with `harness: "opencode"` on OpenCode, durable in
AgentRun's own store, with the host's tools as its only tools. The adapter lives in this folder of the server and
uses the kernel and the ACP adapter’s shared failing-step rule. Its tests are the server's
`test/opencode-*.test.mjs`.

```ts
import { createHarnessRunner } from "@parcha/agentrun-kernel";
import { openCodeAdapter } from "./harness-opencode/index.js";

const runNode = createHarnessRunner(
  openCodeAdapter({
    model: "gpt-6-luna",
    provider: { origin: "https://api.openai.com", credential: () => process.env.OPENAI_API_KEY! },
    sessionsDir: "/var/lib/my-host/opencode-sessions",
  }),
  { store, tools },
);
```

OpenCode is the host's install, pinned exactly: `npm install --save-exact opencode-ai@1.19.6` (an optional peer of the
server). npm installs the platform's binary as that package's own optional dependency. The adapter checks the
binary it would run when it is made: the platform package's version, the binary's sha256 for the Linux x64 builds, and
the version it reports. A mismatch is `OpenCodePinMismatch`, a missing binary `OpenCodeNotInstalled`, each naming the
install line. `OPENCODE_BIN` names a binary in place of the platform package's.

- **One `opencode serve` per drive.** Each drive of a session starts the pinned `opencode serve` on the loopback
  interface, with a password of its own, in fresh private directories (its HOME and XDG config, data, cache and state).
  It runs in a fresh folder of the drive's own (below); the model is told the host's workspace (`io.cwd`) is its
  working directory, which the host's file tools take as the run's folder. Its environment is an allowlist: `PATH`, `LANG`, `TZ`, its own directories, its config and OpenCode's own switches (no
  autoupdate, no model list fetch, no language server download, no default plugins, no `~/.claude`, no external skills,
  no project config) and npm set to offline, so OpenCode's install of its plugin package at each start ends at once and
  asks no package registry. Nothing else of the host's reaches it, and its process group ends with the drive. The host's
  tools, a shell among them, run outside OpenCode and see none of these settings.
- **No config from above its working directory.** The pinned build reads `.opencode/` and `opencode.json` from every
  folder between its working directory and its project's root, and imports the plugins they name, whatever its
  project-config switch says. Its project's root is the nearest folder up with a `.git` (`/` with none), and no switch
  of the build's names another. So each drive runs OpenCode in a folder made for it alone: a fresh, unpredictable name
  (`mkdtemp`, 0700) in the session's folder, holding nothing but an empty repository. OpenCode's project is that folder,
  and its walks stop there, whatever any folder above it holds or comes to hold. The folder goes, whole, with the drive.
  Backstops, each refusing the drive before OpenCode starts: no folder above the drive's, up to `/`, may hold
  `.opencode`, `opencode.json` or `opencode.jsonc` in any case and of any kind (a link is never followed), and the
  refusal names the folder; git must take the folder as its repository's top (a drive needs git on `PATH`); and the
  folder must hold only its repository. Once OpenCode listens, and before any prompt, OpenCode itself must say that
  folder is both its working directory and its project (`/path`, `/api/location`), or the drive stops. A stop kills
  git's check.
- **The host's tools only.** Every OpenCode tool is denied, and the host's tools reach it as one MCP server of the
  adapter's own on the loopback interface, behind a key of the session's. OpenCode names them `hands_<tool>` to the
  model; every event the adapter reports uses the host's own names. Each call is a kernel effect, whose intent is
  durable before it runs, so a `never` tool a crash cut off is reported, never run again. A long call reports MCP
  progress every 15 s, so OpenCode's call timeout never ends a call that waits on a person.
- **The model behind a proxy.** OpenCode's one provider is OpenAI's Responses API at the session's model proxy, with a
  key of the session's. The proxy forwards `POST /v1/responses` only, fixes the model, stores nothing at the provider,
  refuses a provider-hosted tool and drops any function that is not the host's, and asks the runner before every paid
  request, so the turn cap and the host's budget hold. Each response's usage comes back to the runner. OpenCode's own
  agents are off, its title and summary agents among them, and the session has a title of its own, so it makes no side
  request (`test/opencode-real.test.mjs`).
- **Unfinished answers.** After five consecutive answers that break off, finish without anything to act on, or
  contain only unreadable calls, the proxy refuses the next request before admission and the turn fails. A whole
  answer or a new message resets the count. Summaries stay outside it. A turn that ends on an answer that broke off,
  has an unknown end reason or ends for tool calls with none in it fails too. An answer that ends cleanly with no words
  and no call (spaces and newlines are no words) counts with the others, but fails no turn: the turn it ends completes
  with nothing said, and the server decides what follows.
- **The session's instructions.** They are the prompt of OpenCode's one agent, in place of OpenCode's own. OpenCode
  still adds its environment lines (the model's name, the working directory, the platform and the date). A host's own
  lines (the server's shared date line among them) come in the session's instructions.
- **The host's skills, and no others.** `openCodeAdapter({ skills: [{ name, files }] })`: the instructions list each
  skill by name and description, and the model reads its files with `read_skill_file`. The skills are checked when the
  adapter is made (`skillProblems`).
- **Durable in the host's store.** OpenCode is event-sourced. Its events for the session (`/sync/history`) are
  mirrored into the session's records before every paid request, before every `never` tool call and at each turn's
  end. The next drive gives them back to a fresh OpenCode (`/sync/replay`), so a follow-up, a stop or a crash never
  loses a turn the records hold. A turn a crash cut off gets the kernel's recovery note as a user message, naming each
  call and how it ended.
- **Events.** A session reports exactly `text`, `tool_start` (its call id, the host's name and the whole arguments),
  `tool_end` (whether it failed, and its result text, once that is durable) and `turn_end`. The cost of a request
  comes only on the runner's booking.
- **Stop.** `interrupt()` aborts OpenCode's turn and waits up to 3 s for its end to be in the records: the next message
  is a plain turn. If it does not end in time, the drive is halted and the next turn is a recovery.

- **OpenCode's network, held, where the host asks for it.** With `provider.egress: { jail }`, a path to the host's
  `agentrun-jail`, each drive's OpenCode and everything it starts run in that jail
  (`agentrun-jail pane --network-only --serve`). Only this option turns it on. AgentRun Server gives it to
  a run on its host's OpenCode Go login under `AGENTRUN_LOGIN_EGRESS=required`, and to no other.
  - It connects to two TCP ports on the loopback interface, the session's model proxy and its MCP server, and to no
    other: no other host or port, no UDP, so no DNS. The kernel holds that (Landlock and seccomp).
  - It has one listener, on loopback, and opens no other. The kernel answers a connection to it only where it is signed
    (TCP-MD5) with a random key the jail alone holds. The jail opens one for each connection this process asks for, over
    a descriptor the two alone share, and hands it over. Any other process of the machine, of whatever user, gets no
    answer from that port. The drive's password is still required behind it. A process that may trace this one or the
    jail (root, or an unconfined one of the same user) can take what this one holds, the password included, as it can
    without the jail.
  - It needs Linux 6.7 or newer, a kernel built with TCP-MD5 (`CONFIG_TCP_MD5SIG`), and an `agentrun-jail` of this
    release. The jail checks the kernel for both before it starts anything; on one without TCP-MD5 it refuses with
    `TCP_MD5SIG_EXT: ENOPROTOOPT`. Where the jail is missing or refuses, the turn fails before any model request, with an
    error that begins `model_login_egress`, and OpenCode never starts. A host that wants to know before it takes a run
    asks the jail itself first, with the same flags.
  - The check of the binary doesn't start OpenCode either (`verifyOpenCode(…, { start: false })`): the pinned sha256
    says its version. So the adapter refuses a platform with no pinned sha256, which today is every one but Linux x64.
  - A SIGTERM or SIGHUP to the jail ends no turn while this process lives. When this process ends, however it ends, so do
    the jail and OpenCode.
  - It holds the network alone. OpenCode reads what files its user may.

- **An OpenCode Go plan as the payer.** With `provider.go` and an `origin` of Go's Responses API
  (`https://opencode.ai/inference/go/openai`), the session's proxy sends OpenCode's requests to a person's
  [OpenCode Go](https://opencode.ai/docs/console/go/) subscription (`host/go.ts`). OpenCode itself has the proxy's
  address and its session key alone, as with any provider.
  - Each request carries one `x-opencode-session` for the session, the same on every drive. The host sets the credential
    and, in `headers`, the user agent.
  - Its usage is booked with `billing: "plan"`.
  - A 401 is the host's `refused` to answer: a new credential has the request sent again, once. A 403 ends the turn.
  - A 429 or a 402 is read against Go's usage endpoint, on the same credential. Where a meter there says `rate-limited`,
    or the answer was a 402, the turn ends, and its `turn_end` carries the limit (`planLimit`). Any other 429 is a limit
    on the rate, and OpenCode asks again.
  - An answer whose usage says the person's balance paid (`usage.opencode.billing_source: "balance"`) ends the turn at
    that answer: no other request is sent, and the answer is booked. The other payers Go names (`go`, `go-plus`, `free`,
    and `byok`, the person's own key at another provider, which spends their money there) end nothing.
  - A turn the plan ended is over, with its end in the session's records. The next message, in the same process or after
    a reopen, is a turn of its own: the ended one is not recovered, and its words stay in the conversation.
  - Go's docs do not say which status or body a request past a limit gets. The rules above are what the adapter assumes.

  In AgentRun Server only a run on its host's OpenCode Go login is on a Go plan (`model_access` provider `opencode`; the
  server's README, "A run's model login from its host").

OpenCode is MIT-licensed (https://github.com/anomalyco/opencode). The server ships none of it.
