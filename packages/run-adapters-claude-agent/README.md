# @parcha/agentrun-harness-claude

The Claude Agent SDK as an AgentRun harness (adapter id `claude-agent`): a DSL `agent` node runs on the Claude Agent CLI
through `@parcha/agentrun-kernel`, durable in AgentRun's own store, with the host's tools as its only tools.

The host brings the SDK: `@anthropic-ai/claude-agent-sdk` is an exact optional peer dependency (0.3.355, whose CLI is
2.1.355), used under Anthropic's terms, and this package never ships it. Install it with its optional dependencies (they
carry the CLI for your platform), or load it where your runtime installed it and pass it in.

```ts
import { createHarnessRunner } from "@parcha/agentrun-kernel";
import { claudeAgentAdapter } from "@parcha/agentrun-harness-claude";

const runNode = createHarnessRunner(
  claudeAgentAdapter({
    model: "claude-sonnet-5-5",
    provider: { origin: "https://api.anthropic.com", credential: () => process.env.ANTHROPIC_API_KEY! },
    sessionsDir: "/var/lib/my-host/claude-agent-sessions",
    // Optional: the SDK module and its CLI from where the host installed them (checked against the pins).
    // sdk, sdkVersion, cliPath,
  }),
  { store, tools },
);
```

- **Pinned, and checked.** Making the adapter checks the SDK's version and the CLI's sha256 and version against the
  pins; a mismatch throws `ClaudeAgentPinMismatch` (which pin, expected, found), and a missing SDK or CLI throws
  `ClaudeAgentNotInstalled` ("Claude Agent SDK not installed"). An SDK that starts the CLI as another release is refused
  before the CLI starts.
- **The host's tools only.** The CLI's built-in tools are off. The host's tools are its only tools, served in-process
  and named back to the host's own names; each call is a kernel effect whose intent is recorded before it runs, so a
  call a crash cut off is reported, never repeated. A `PreToolUse` hook denies every other call, and every error inside
  it is a deny. Sub-agents (unless `subagents` turns them on, below), scheduled jobs, worktrees,
  background shells, settings, plugins and MCP servers from settings are off by option, and `test/tool-off.test.mjs` runs
  the pinned CLI against a scripted model that tries each of them: nothing runs, writes or fetches.
- **The CLI's own sub-agents, by option.** `subagents: { maxThreads, maxDepth }` offers the model the CLI's `Agent`,
  `SendMessage` and `TaskStop`, with at most `maxThreads` sub-agents at once, nested `maxDepth` deep. Left out, there
  are none: the model is offered no tool for them. They need the `provider` route, not a `login`. Each has the host's
  tools and works on the session's model (or `smallModel`, where the host gives one); a request for any other is
  refused. Its requests go through the same model proxy, so a host's cap counts them with the main conversation's, and
  its calls go through the same gate, so one that needs approval waits for it. A stop ends every sub-agent with the
  turn. A session keeps them after a restart: their transcripts are restored, and the main conversation is told which
  were cut off and can go on with them; none starts again by itself (`test/children-real.test.mjs`). In
  `packages/serve` the run's setting turns them on, and its tool settings, not the definition's `tools` alone, decide
  on the web tools and the browser ([Subagents](../serve/README.md#subagents)).
- **Claude's own WebSearch, by option.** `webSearch: true` turns on the CLI's WebSearch and nothing else of its own: the
  proxy then admits Anthropic's web search server tool exactly as the pinned CLI sends it, every other hosted tool stays
  refused, and each search the provider reports is booked at $10 per 1,000 (`NATIVE_SEARCH_USD`) beside the tokens,
  into the session's cost and spend cap. A search request has no input bound unless `webSearchAllowance` gives the input
  tokens it may read in beyond its body. WebFetch stays off. Default off.
- **The model behind a proxy.** The CLI talks to a model proxy on the loopback interface with a key of its session's
  own; it never holds the provider key, a sign-in or the operator's settings. The proxy (`@parcha/agentrun-kernel/host`
  with this package's Anthropic policy) forwards only the routes the pinned CLI calls, fixes the model, refuses
  provider-hosted tools and anything the provider would run or fetch on its own, offers the model only the session's
  tools, and asks the runner before every paid request. Every paid request is booked once; the runner alone accounts
  spend.
- **A private machine.** A session runs in its own directories. Its working directory is the host's workspace when the
  host names one (`io.cwd`, where the host's file tools write), so a path the model builds from it is one those tools
  take; otherwise it is an empty directory of the session's. The CLI keeps nothing there. The CLI's environment is an
  allowlist (`PATH`, `LANG`, `TZ`, its own homes and the proxy's address and key).
- **Durable.** The CLI's transcript is mirrored into the session's records (the SDK's session store), so a session a
  process died inside resumes from them on any machine.
- **Steers mid-turn.** A message `steer()` places while a turn runs goes to the CLI at once, at priority `next`; the CLI
  hands it to the model at its next step, after the tool calls in flight finish, in the same turn. The session's
  `message_taken` event says when the transcript holds it. One placed as the turn ends starts the next turn, and one
  placed again under the same id places nothing. Messages that wait together for a turn reach the model as one: the CLI
  joins them, and the session says of each that it was taken.
- **Clients, by option.** With `attach: true` each session gets `attach(client, door)`: a person's stock `claude` terminal UI,
  through the host's socket, is sent the conversation from the session's records, then each message as it comes, and its turns
  go through the host's `door`, never to the CLI. Design: `docs/claude-attach.md`.

`./testing` has a scripted Agent SDK (no CLI, key or network) and a scripted Anthropic Messages API for the real CLI.

Code this package copies from another project is listed in `vendor/durable-harness/UPSTREAM.json` and credited in
[NOTICE](NOTICE).
