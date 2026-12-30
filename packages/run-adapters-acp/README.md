# @parcha/agentrun-harness-acp

Any [Agent Client Protocol](https://agentclientprotocol.com) agent as an AgentRun harness, on the official
`@agentclientprotocol/sdk` (pinned). Private for now: the runner's harness table registers it once that table takes new
entries.

- The agent runs over stdio, in a private HOME with an environment allowlist (PATH, LANG, TZ, then what the recipe
  names), in a process group of its own that dies with the host.
- `initialize` is checked against the recipe's `declares` (`load`, `mcp`): a mismatch refuses with
  `ACP_CAPABILITY_MISMATCH`.
- The host's tools are one loopback MCP server, `agentrun`, given on `session/new`: over HTTP when the recipe declares
  it, else over stdio through a small bridge. Every call runs through the kernel's tool bridge: the host's gate, the
  call's intent in the session's records, then the tool.
- `session/request_permission` goes through the host's gate (allow, deny, park), journaled. The adapter answers
  `allow_once` or `reject_once`, never an `allow_always`, and never trusts the status ACP reports. The host's tools ask
  nothing: a recipe's `allowFile` (Goose's `.config/goose/permission.yaml`) lists them for the agent at each start, and
  the gate asks at the MCP call. A recipe that declares `quirks.permissionTie: "title"` (Cursor's, whose allowlist asks
  for every MCP call, and Antigravity's, since agy asks for every MCP call) has its request for one of the host's announced calls answered `allow_once` without the gate.
- A request for a tool of the host's MCP server that the agent is not given (one its start does not list, named in its
  title or name as the agent names the host's tools) is answered `reject_once` at once: no gate, nothing journaled, so
  nothing parks, and the run gets a notice, `tool "<name>" isn't granted to this agent`. ACP's answer carries no words,
  so the agent reads its own refusal; the notice is for the person. Such a request a parked run left waiting is
  refused the same way on the resume, settled, before the agent starts: its title is read against the server name of
  the start that asked, recorded with it, since Cursor's and agy's recipes name the server per start. A native call of a kind with effects (a shell, an
  edit) is the gate's whatever its title. An agent that calls such a tool without asking is answered by the MCP server
  itself, in the same words.
- An agent's `tool_call` is matched to the MCP call it makes by the tool and the arguments. Which tool it names is read
  from the field its recipe's `announces` declares (Goose's `_meta.goose.toolCall.toolName`, Cursor's `rawInput`, agy's `name`),
  never from its title; a call that field names as another tool is the agent's own.
- `session/load` resumes a session when the recipe declares it and the agent advertises it; the history it replays stays
  off the timeline. With no load, a crash mid-turn restarts the turn on a new agent session with the kernel's recovery
  note, and the conversation so far as a context note.
- ACP has no paid-request hook: the agent's own session store (the recipe's `state` paths) is mirrored into the
  session's records at turn end and after each finished tool call, credential files left out.
- A recipe's `holdStops: true` starts the agent with SIGTERM, SIGINT and SIGHUP blocked (GNU `env` on Linux), so its turn
  goes on when a platform that stops a container signals every process in it; the host still ends it with SIGKILL. Muse
  sets it. It is for an agent that keeps the block and starts no helper that clears it: Grok and Antigravity do not.
- Under `ownTools: "refused"` the agent's own permission requests are answered `reject_once` at once, and on Linux a
  watch reads the processes it starts every 100 ms: any but the stdio bridge ends the run with `ACP_OWN_TOOL_RAN`. A
  recipe's `helpers` name the programs the agent starts to do its own work (a daemon, the shell that supervises it), each
  by what starts it, the real file it runs (its path, device and inode) and its exact arguments (literals, `{home}`, `{agent}`, `{int}`, `{hex:N}`, `{env:NAME}` for what the
  start's model proxy gave it in that variable, a script's `{ "sha256" }`, the `{ "rest" }` a supervisor hands its child); a helper's child that no entry names is
  still the agent's own. Its environment is read too: a process that carries a loader variable (`LOADER_VARIABLES`:
  `NODE_OPTIONS`, `LD_PRELOAD`, `BASH_ENV`, `GIT_CONFIG_*` and others) the agent was not started with, or with another
  value, is no helper unless its entry's `env` names that value, and neither is one whose environment cannot be read. One case is matched by
  its parent and exact arguments alone: a helper whose program the runner's user may execute and not read (`/bin/sh` at
  mode 0711), since the kernel then refuses that user the process's file and environment. A trip, a stop or the agent's exit ends every process below the agent (stopped first, so none
  it starts meanwhile is missed) and every process group one was seen in, the agent's own included: the group whole
  while it holds a process, each in the session it was read in, and that session is one made below the agent (the
  agent's own, or one a process below it leads), and each process read in it one by one either way. A group is kept
  while it holds a process (the host is read for that at most every 2 seconds), so a child a supervisor leaves as it
  ends goes too. A helper whose parent has ended is still read, judged as what started it, and so is what it starts; one
  no look saw start ends the run. A look that cannot read /proc (no file left to open), or that finds more than 256
  processes below the agent, ends the run, since the watch cannot see all of it; it never ends the process that serves
  other runs. The end is taken again until a read shows that nothing seen below the agent still runs.
  A kernel built without `CONFIG_PROC_CHILDREN` lists no process's children: there each look reads every process's
  parent, and the looks take at most a quarter of the time, so a host with thousands of processes is looked at less often
  than every 100 ms. On Linux an agent is not started where neither can be read (`hidepid` hides the parents too).
- A plan-billed agent (`billing: { kind: "plan", maxTurns, maxToolCalls }`) is stopped at the owner's limits with
  `ACP_TURN_LIMIT` or `ACP_TOOL_CALL_LIMIT`: the adapter counts `session/prompt` turns and tool calls itself.

```js
import { acpAdapter } from "@parcha/agentrun-harness-acp";

const adapter = acpAdapter({
  recipe: {
    id: "goose",
    command: "/opt/goose/bin/goose",
    args: ["acp"],
    env: { GOOSE_MODE: "approve" },
    files: { ".config/goose/config.yaml": "extensions: {}\n" },
    state: [".local/share/goose/sessions"],
    declares: { load: true, mcp: "http" },
    billing: { kind: "plan", maxTurns: 40, maxToolCalls: 200 },
  },
  sessionsDir: "/var/lib/agentrun/acp",
});
```

The tests run on a fake ACP agent (`testing/fake-acp-agent.mjs`, exported as `@parcha/agentrun-harness-acp/testing`) that plays Goose (load, MCP over HTTP, a permission
request for every tool) and Cursor (load, permission for shell and MCP but not edits), and an agent with no load.
