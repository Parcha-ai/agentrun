# AgentRun source connector

The AgentRun connector, a Python CLI with an opt-in OSS remote execution mode. The default `connect`, `discover`, `daemon` and telemetry commands observe existing sessions on either a compatible OSS server or hosted AgentRun. `remote` imports the selected native setup as an AgentRun agent and allows the destination to run it on its source machine.

| | |
| --- | --- |
| PyPI distribution | `parcha-agentrun-connector` |
| Command | `agentrun-connector` (also `python -m agentrun_connector`) |
| Import package | `agentrun_connector` |

The main CLI (`npx @parcha/agentrun connect`) runs this same observer and prepares its dependencies automatically. The standalone Python distribution exposes it as `agentrun-connector`. The similarly named PyPI package `agentrun-cli` belongs to another project.

Python 3.12+ is required. Observation needs nothing else:

```sh
pipx install parcha-agentrun-connector     # or: uv tool install parcha-agentrun-connector
agentrun-connector --help
```

Until a release publishes it to PyPI, install it from a checkout of this repository. Remote execution (`remote`) always uses the same reviewed source checkout as the OSS server, with Node 24.22.3+ for its runtime; live execution also needs the source machine’s existing signed-in Claude Code or Codex CLI. History-only import reads the selected project’s local logs without requiring native sign-in.

```sh
git clone https://github.com/Parcha-ai/agentrun && cd agentrun
uv tool install ./connector
pnpm install --frozen-lockfile && pnpm run build
```

The installed `agentrun-serve remote-bridge` command supplies native discovery, launch and learning through the existing AgentRun runtime. When working from a checkout instead of an installed runtime, pass `--bridge /absolute/path/to/packages/serve/dist/native/remote-worker-bridge.js` to discovery, connection or worker commands. This is a local executable path chosen by the source-machine operator; it is never supplied by the remote server.

## Observe agents that already run elsewhere

Use ordinary `connect` when a terminal, backend, Docker deployment or job queue already starts the agent. The OSS
server accepts the same metadata and OpenTelemetry protocol as hosted AgentRun. It records reported activity,
harness, model and token usage without taking over execution or importing the agent definition. No model key or
Node remote bridge is needed for observation. Choose `remote connect` below when AgentRun should start new jobs.

For native telemetry in a deployment, install this Python connector in the source environment and configure a
Collector using the existing command:

```sh
agentrun-connector setup --target deployment
agentrun-connector connect --origin https://your-console.example --workspace-id local \
  --telemetry --subscribe-harness claude --name "Backend agent" \
  --state-dir /private/agent-observer
```

The OSS workspace is `local`; hosted destinations use the workspace returned by their authenticated identity.
Without `--workspace-id`, `connect` takes the workspace this machine last connected to at that origin, else the
identity's `default_workspace_id`, else its only workspace, and asks only when none applies.
The CLI securely prompts for the destination's API key, exchanges it for a connector-scoped credential, and
retains only that scoped credential. OSS uses API-key enrollment, not hosted device sign-in. An unattended
installation may use `--credential-file` with a mode-0600, source-user-owned JSON file containing `origin` and
`api_key`, or `--credential-env` naming a securely injected environment variable. Never put the credential in a
prompt, URL or command argument. Remove temporary enrollment material after successful connection.

Review the generated private Collector configuration, harness environment and hook fragments. Deploy the
Collector through the source environment's supervisor, then apply the log-specific environment to a **new**
harness process. For a backend SDK, configure the actual child execution environment and merge lifecycle hooks
with existing hooks; preserve the application's tools, prompts, permissions and tracing destination. A separate
Collector needs an explicitly reachable receiver; generated fragments default to loopback. `--subscribe-harness
codex` selects Codex instead. Keep the connector state and Collector queue across container replacement.

For existing local sessions, use `agentrun-connector discover`, then ordinary `agentrun-connector connect` to select only the sessions,
projects or harness subscriptions you want. This polling mode runs the existing observer daemon. OTLP mode uses
the externally supervised Collector instead; `daemon stop` does not stop that Collector.

Receivers advertise token support per harness. `agentrun connect` automatically reads reported usage for the
approved coding-agent sessions, projects or harnesses (Claude Code, Codex, pi, OpenCode, Goose, Grok Build (Cursor), Antigravity,
and Copilot), including native sessions that finish between polls. This works with ordinary local session recording.
It requires no Collector, hooks or harness restart.

Accounting starts at pairing. Existing Codex cumulative counters establish a baseline. Claude Code can repeat
an API request on several content blocks, and only increases to that request's counters contribute. Input totals
include cache reads and writes for both harnesses. The connector checkpoints usage with its queued events,
and destinations advertising measurement IDs can recognize the same native usage from two paired observers.
For receivers that support cumulative requests, Claude updates a single workspace-scoped receipt per response,
so a resumed session or a second observer can deliver its final counters in any order. Codex uses its native
per-response records when available and otherwise reads changes in the session counters.
The timestamp, model and numeric counts accompany the session's opaque identifier. The default selection shares
activity and counters. A session that records no counters supplies no token total. Missing
records, dropped queue entries, a bounded read gap or a rotated Codex file can leave partial coverage.

Receivers advertising `session_labels: true` also receive bounded native session titles and project basenames
for the selected sessions. Delegated sessions can use their native task basename and nickname. Conversation
previews, prompts and full paths are never used as labels; unsafe names fall back to a harness label and a stable
ID suffix. An idle session's renamed title is refreshed without waiting for its activity to change. Older receivers
continue receiving the original activity metadata, without these additional fields.

To share conversations with the workspace, run `agentrun connect --share-session-details` and select the
coding-agent sessions, projects, or harnesses to share. On a compatible destination, the polling
connector sends retained user and assistant text plus tool calls, arguments and results for those selections.
A project or harness selection also covers future matching sessions. Long entries are marked as truncated.
The connector redacts recognized credential values and patterns; other sensitive content in messages and
tool output can be visible to workspace members. Reconnect with the desired selections and omit the flag
to end future transcript sharing. Previously delivered entries follow the destination's retention policy.

To allow a workspace to run remote replies, new turns, and setup capture on selected harnesses, opt in with
`agentrun connect --allow-remote-commands`. By default (`--remote-tools read-only`), remote turns run with
no writes and no user or project MCP servers:

- **Claude Code:** `--restricted --safe-mode --setting-sources ""` with `--permission-mode plan`, only its file-reading tools enabled (write, shell, and web tools disabled), and `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`. No user, project, or local settings, hooks, or plugins load, and file tools stay inside the session's project directory.
- **Codex:** read-only, network-disabled sandbox (`sandbox_mode="read-only"`) with web search, apps, and every server returned by `codex mcp list --json` disabled. Sandboxed read-only shell commands remain available to Codex.
- **pi:** `--tools read,grep,find,ls --no-extensions`.
- **Copilot:** `--available-tools=view,grep,glob`, explicit tool denies (`shell`, `write`, `memory`, `url`), `--disable-builtin-mcps`, `--disallow-temp-dir`, `--disable-mcp-server=<name>` for every user, workspace, or plugin server listed by `copilot mcp list --json` and workspace MCP configs, plus `COPILOT_ALLOW_ALL=false`, `COPILOT_ALLOW_PROCESS_SPAWN=false`, `COPILOT_PLUGIN_DIR_ONLY=true`, `COPILOT_DISABLE_RESUME_AUTO_CD=true`, `COPILOT_ASSISTED_APPROVAL=false`, and `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS=false`. Turns refuse to start if any user or repository hook is configured or unreadable.
- **Goose:** `GOOSE_MODE=chat` with `--no-profile` so default profile extensions do not load.
- **opencode, Cursor, and Antigravity:** refused in read-only mode.

Read-only turns fail closed if an installed CLI lacks a required isolation flag or environment control, if MCP listing fails, or if configured Copilot hooks cannot be disabled. Read-only mode prevents unattended writes and MCP tool calls (and disables hooks and profile extensions on Claude Code, Copilot, and Goose), but it does **not** prevent the model from reading files accessible to the harness (including user-readable files outside the session's project directory on Codex, pi, and Copilot) or returning text derived from readable files in its reply. Output redaction catches recognized secret patterns and environment values, not encoded, split, or paraphrased content. Reconnect with `--remote-tools own-config` only if you want remote turns to run under your full local CLI permission settings.

### Remote turn environment

Remote turns start with a small, documented environment. After upgrading, reconnect to restart the
daemon. Saved CLI logins still work. For each extra variable a CLI needs, export it where the daemon
starts and append `--pass-env NAME` to your usual connect command. Keep your origin, workspace,
selections, tool mode and existing opt-ins, including all other `--pass-env` flags.

For example, these commands connect Codex to an OSS workspace using an exported provider key.
Replace the example origin with your server's URL and choose the command for your installation.

```sh
agentrun connect --origin https://your-console.example --workspace-id local \
  --subscribe-harness codex --allow-remote-commands --pass-env OPENAI_API_KEY
npx @parcha/agentrun connect --origin https://your-console.example --workspace-id local \
  --subscribe-harness codex --allow-remote-commands --pass-env OPENAI_API_KEY
agentrun-connector connect --origin https://your-console.example --workspace-id local \
  --subscribe-harness codex --allow-remote-commands --pass-env OPENAI_API_KEY
```

With Claude Code on Bedrock add `--pass-env CLAUDE_CODE_USE_BEDROCK --pass-env AWS_PROFILE --pass-env AWS_REGION`.
For Vertex AI add `--pass-env CLAUDE_CODE_USE_VERTEX --pass-env ANTHROPIC_VERTEX_PROJECT_ID --pass-env CLOUD_ML_REGION`
and, if needed, `--pass-env GOOGLE_APPLICATION_CREDENTIALS`.

Only the machine owner chooses the names. Use letters, digits and underscores (ASCII, leading digit
excluded). The connector saves only names in private local state. Reconnecting replaces the list,
so omit the flags to clear it. Each variable is available to **all selected CLIs**, including their
preflight checks and child tools. Only share variables those tools should have. A service must supply
the variables in its own environment. The connector cannot determine saved login status from session
discovery. If a turn reports a sign-in failure and a known key is set locally but omitted, the error
names the variable and shows the flag to append.

Both tool modes use these defaults for CLI checks and turns:

- Runtime and OS: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `USERPROFILE`, `SYSTEMROOT`, `SystemRoot`,
  `WINDIR`, `COMSPEC`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`.
- Locale and terminal: `LANG`, `LANGUAGE`, the standard `LC_` categories (including `LC_ALL`), `TZ`,
  `TERM`, `COLORTERM`, `NO_COLOR`, `TMPDIR`, `TMP`, `TEMP`.
- XDG: `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`,
  `XDG_CONFIG_DIRS`, `XDG_DATA_DIRS`.
- Certificates and proxies: `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`,
  `CURL_CA_BUNDLE`, plus `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms.
- Only the selected CLI's locations: Claude Code (`CLAUDE_CONFIG_DIR`), Codex (`CODEX_HOME`),
  pi (`PI_CODING_AGENT_DIR`), OpenCode (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `OPENCODE_DATA_DIR`, `OPENCODE_DB`),
  Goose (`GOOSE_PATH_ROOT`), Cursor (`CURSOR_CONFIG_DIR`), Antigravity (`AGY_DATA_DIR`),
  Copilot (`COPILOT_HOME`, `GH_CONFIG_DIR`).

Provider keys require explicit opt-in. Only `--remote-tools own-config` includes `SSH_AUTH_SOCK`.
Read-only mode always excludes it and applies the tool restrictions above last.

Receivers advertising `cli_learning.session_association: true` can also show learning status beside an
observed session. The source checks the exact project (or an enclosing project) and runtime against existing
AgentRun hook receipts, configuration and a private connection for the same server. It signs the association
with that connection's scoped credential; credentials, full paths and raw native session IDs are not sent.
Configuration alone does not establish activation: the receiver must have a hook receipt from that same
native session before reporting learning on. Missing setup, unreadable configuration and delegated sessions
are reported separately. This status check never installs hooks, enrolls a project or reads conversation history.

Upgrade the receiver before enabling new connector metadata. Before rolling the receiver back to a version
without this capability, drain pending events through a compatible receiver. Pending events retain their exact
payloads for safe retries; an older receiver cannot accept those fields, even though new observations omit them
when the capability is absent.

A Codex harness or project subscription follows loaded sessions, including delegated and exec agents, before
bounded history discovery. An explicitly selected historical session remains selectable. A loaded idle session
is not reported as running, and an unavailable native interface does not prove the agent finished. The local
observer reads at most 32 MiB of counter data per poll, rotating among loaded sessions on busy machines.

Open **Connected agents**, **Runs** or **Mission Control** to inspect observed sessions. Verify a real activity or
usage receipt at the destination; local CLI status alone does not prove Collector delivery. Sessions remain
read-only: idle does not prove a job completed, and a missing heartbeat is not a model failure. Stop the Collector
through its supervisor to pause telemetry. `agentrun-connector disconnect --state-dir /private/agent-observer` stops local
observation and prompts for a fresh OSS owner credential to revoke the connection. The restricted connector
credential cannot authorize its own remote revocation. For authorized unattended disconnection, provide a fresh
private origin-bound owner credential file (the same `origin`/`api_key` format and ownership rules as enrollment):

```sh
agentrun-connector disconnect --state-dir /private/agent-observer \
  --credential-file /private/disconnect-owner.json --yes
```

Alternatively, with the owner credential securely injected as `AGENTRUN_OWNER_KEY`, specify the same destination
origin used to connect:

```sh
agentrun-connector disconnect --state-dir /private/agent-observer \
  --origin https://your-console.example --credential-env AGENTRUN_OWNER_KEY --yes
```

Replace the example origin with your connected destination; the variable name is passed, never its value. Require the result's
`status` to be `disconnected` before treating remote revocation as complete. `revocation_pending` means local
observation stopped but the destination has not confirmed revocation; correct authentication or connectivity and
retry. Remove temporary owner credential material afterward. Successful revocation preserves received history
and refuses further ingestion with the old connector credential.

The OSS receiver accepts Collector HTTP/JSON logs, including bounded gzip, and advertises its formats at
`/api/v2/control/connectors/capabilities`. It retains deduplication receipts for seven days, shows session activity
for 90 days and keeps usage buckets for 90 days after the bucket’s UTC day ends (source day for polling increments, received day for OTLP). A stale session's internal
record remains only while its accepted usage still needs it; cleanup runs at startup and every minute, including
for revoked connections. Older event timestamps cannot recreate expired receipts or count tokens twice. Each
connector accepts up to 2,000 new events per minute, 100,000 receipts in the rolling window and 1,000 retained
sessions; the server allows 100 connectors. Capacity refusal is visible and supplies retry guidance instead of
silently dropping deduplication records. The console reads observations through authenticated `/v2/observations`.

Polling connectors can request `/api/v2/control/connectors/capabilities?usage_ids=true`. When the receiver
advertises `measurement_ids`, the heartbeat supplies a workspace scope that lets separate installations
identify the same native request. This keeps its tokens counted once across retries, restarts and overlapping
selections. The `cumulative_request` capability lets later Claude Code readings complete the same request.
Historical polling totals received without request IDs retain their original counts.

Observation does not inject lessons into subsequent backend jobs. For checked self-improvement while your
application keeps starting jobs, use the [Claude Agent SDK](../docs/tutorials/claude-sdk-learning.md) or
[Codex SDK](../docs/tutorials/codex-sdk-learning.md) integration and verify accepted learning on a fresh run.
The current SDK wrappers are TypeScript integrations; observing a Python SDK process does not install one.

## Connect an existing setup

In the OSS console, choose **Connect agent → Another machine** and create a short-lived enrollment token. On the source machine:

```sh
agentrun-connector remote discover --project /work/project --runtime claude-code
agentrun-connector remote connect --origin https://your-console.example \
  --project /work/project --runtime claude-code \
  --state-dir /private/project-connector
```

`remote connect` prints the setup-export scope, asks for the token without displaying it, then imports the selected setup and starts an outbound worker. New connections request setup sync by default; the owner enrollment must grant `config_sync`. Use `--no-sync` to omit that capability. For Codex use `--runtime codex`. Select a discovered named agent with `--selector-kind agent --selector-name NAME`, or a Codex profile with `--selector-kind profile --selector-name NAME`. Without those flags the exact project is selected. Discovery never scans or imports historical sessions.

For automation, supply a private mode-0600 file owned by the source user containing two JSON fields: `origin` for the exact destination origin and `api_key` for the enrollment token using `--credential-file /private/enrollment.json --yes`. The enrollment credential is not retained. State contains only the connector-scoped credential and the locally approved target. Never put a token in a prompt, URL or command argument.

The imported agent uses ordinary AgentRun revisions and learning controls. Turn on self-improvement in the destination and edit the owner's standing corrections in Learning. The worker supplies the pinned corrections to later runs; original source files and credentials remain on the source machine. With setup sync enabled, portable instructions, authored skill assets, project files and configuration requirements also form a separate destination snapshot; credential values are never copied. Native connections do not generate automatic notes or skills, compile learned workflows, or launch extra reflection sessions.

## Keep a setup synced

Setup sync currently requires Linux. Its exporter uses file-descriptor-relative reads; macOS and other platforms report `unsupported_platform` rather than using an unsafe fallback. It captures raw instruction layers, complete authored skill directories, project file bytes and modes, dirty/untracked nonignored files, and bounded Git HEAD history. Defaults bound a snapshot to 10,000 entries, 8 MiB per file and 64 MiB of content; the dedicated transport envelope is 128 MiB. Staged Git index changes, required links, submodules, filters, unsupported settings, hooks/plugins or literal secret-bearing content make a snapshot incomplete. Credentials referenced by name are destination requirements, not copied values. An incomplete or failed export blocks Move while retaining the last good snapshot.

The source worker checks for setup changes every 30 seconds. It records each upload privately before sending it, retries the same generation/sequence and exact bytes after an uncertain reply, and skips unchanged snapshots. Only the locally approved target and roots can be exported; server commands cannot request an export or supply paths. Turning Keep source in sync off pauses this worker. Turning it back on resumes the same worker with a fresh snapshot and generation; any pending payload from the previous generation is retained privately for review and never replayed into the new one. Revoked connector authorization still stops uploads until explicit source authorization. Previous-credential journals remain private and never migrate to the new authorization. If an enrollment reply is lost and its code later expires, explicitly supplying a fresh owner code starts a new operation while retaining the old operation receipt for review.

Readiness includes built-in tools, not just MCP servers. The current resolver verifies explicit Codex 0.171.0 configurations and Claude Code 2.1.322 named agents with supported tool allowlists. Account plugins, cloud skills, unknown native versions or model-specific tools remain named prerequisites until their destination equivalents are verified. Supported HTTP MCP connections preserve Codex tool allow/deny lists, Claude's qualified tool selectors and resource operations, with explicit destination account binding. Configured servers never silently become unrestricted grants. Stdio connections and unsupported authentication helpers remain prerequisites. Managed AgentRun supports resource-only servers; native Codex 0.171.0 has a resource-only discovery limitation.

Source credentials and account identities are not exported. For supported Codex file-backed sign-in, the source reads bounded local account metadata and exports only fixed authentication-mode and policy labels, without refreshing credentials or contacting a provider. Managed system policy, refresh-due or unresolved account policy remain prerequisites. Codex project settings also need an explicit trusted source project, and AgentRun needs its own model access.

Once the snapshot and destination requirements are ready, **Move to AgentRun** keeps the same agent identity and switches its execution to the server. Moved agents can learn checked workflows through server-side compilation, replay and eligible audit runs, using isolated project copies without adding source CLI prompts. See [source sync](../docs/source-sync.md) for project continuity, conflict handling and compatibility limits.


Existing connections do not acquire setup-export permission on upgrade. In the destination, authorize setup sync for the **existing connector**, enabling its source separately if previously disabled, and obtain a fresh origin-bound enrollment file. Stop its source worker through its supervisor after native jobs finish, then run:

```sh
agentrun-connector remote enable-sync --state-dir /private/project-connector \
  --credential-file /private/sync-enrollment.json
```

This action prints the export scope, rotates only that connector's credential, and keeps its target and agent identity. It refuses rotation while a worker holds native work; no job is killed to enable sync. An ordinary worker request cannot undo an owner-disabled source.

To sync an already captured Codex or Claude CLI agent without granting remote native execution, first enable CLI capture for the exact project and destination, then connect with `--sync-only`. The source proves the existing association with a destination-bound credential proof; the same agent ID and history are retained. Observation alone is not enough to adopt an agent. `--sync-only` does not authenticate the native runtime or poll native command queues.

## Choose live runs, history, or both

Choose the same scope in the console enrollment dialog and on the source machine. The server grants a maximum capability; the source CLI must explicitly opt in too.

```sh
# Preview only the selected project/runtime. No enrollment or upload.
agentrun-connector remote history-preview --project /work/project --runtime codex

# History only: no native launch, worker, model calls, or automatic learning.
agentrun-connector remote connect --origin https://your-console.example \
  --project /work/project --runtime codex --history-only --no-sync \
  --state-dir /private/project-history

# Both: selected historical conversations plus live runs.
agentrun-connector remote connect --origin https://your-console.example \
  --project /work/project --runtime codex --history \
  --state-dir /private/project-connector

# Refresh history for the exact target already approved in this state.
agentrun-connector remote import-history --state-dir /private/project-connector
```

Without a history flag, connection enables live runs and default setup sync, without importing past conversations. `--history` and `--history-only` require project selection: native logs cannot reliably attribute conversations to a named Claude agent or Codex profile. Select project history separately from a named setup’s live connection.

Only ended, settled conversations from that project and runtime are exported. Recent active files, child sessions and oversized sessions are skipped; source previews and import receipts report skipped counts. The source scans for secrets before sending bounded pages. Repeating `remote import-history` preserves stable source session IDs, so the server deduplicates previous imports. Imported history stays historical; turn on self-improvement separately for future live runs.

A history-only connector cannot execute native runs. With `--no-sync` it needs no worker; otherwise its worker exports setup only. It cannot upgrade itself to execute. Create a fresh live enrollment and a separate private state directory to enable execution later. If an upload stops partway through, run `remote import-history` again for the same state; already imported sessions are retained.

## Worker lifecycle

```sh
agentrun-connector remote status --state-dir /private/project-connector
agentrun-connector remote worker --state-dir /private/project-connector --foreground
agentrun-connector remote disconnect --state-dir /private/project-connector
```

`--no-start` on connect saves/imports the setup without starting the worker. A foreground worker is suitable for an existing service supervisor; no system service is installed automatically. `remote worker` without `--foreground` starts a detached worker. The lock, not a stale PID file, determines whether one is running. Revoking the connector from the console or disconnecting it stops execution at the next poll. Keep the source state directory private and persistent. A new destination or replacement connector uses a new state directory. Disconnect disables setup export locally before attempting server revocation, so an offline destination cannot leave export enabled; retry disconnect to finish remote revocation.

Remote execution shares the task prompt, results, tool activity, token usage and bounded standing-instruction evidence needed for learning. It is not metadata-only observation. Only locally selected targets may execute; the destination cannot choose an arbitrary directory, binary or environment. Native permissions remain in force. Interactive approval cannot be answered by this bridge, so the run fails visibly and must be continued in the native CLI.

Commands carry renewable leases and deadlines. Losing a lease, revocation, cancellation or timeout stops source children. Dispatch is journaled before a model call; an interrupted call is not automatically replayed. A server restart, source crash or lost acknowledgement can therefore produce an explicit unknown outcome rather than a duplicate side effect. Inspect the native project before retrying. Historical conversations are transferred only when explicitly selected using the history options above. A live connection does not import them by default.

## Validation

```sh
uv pip install --python /path/to/venv/python './connector[test]'
PYTHONPATH=connector/src /path/to/venv/python -m unittest discover -s connector/tests -v
node --test packages/serve/test/remote-worker-bridge.test.mjs
```

Tests use local synthetic network peers and native CLI fixtures, never paid models or user session data. The Collector integration test requires its external test binary. Live verification is a separate opt-in exercise against a selected destination and source project.

Polling sequence checkpoints persist across disconnects and destination changes; pending metadata is still discarded at those boundaries. The receiver can retain a session's last sequence across re-enrollment, so only the next fresh observation is sent with a higher sequence. Upgrades seed this checkpoint from existing local session rows before clearing them. A checkpoint already erased by an older version cannot be reconstructed locally: if an earlier destination cycle already caused updates to be ignored, reconnect with a separate state directory (a new installation identity). Invalid or exhausted checkpoints also require a separate state directory; they never wrap or reset.

Changing approved selections discards pending observations for removed or changed selections before saving the new consent, even with `--no-start`. Selecting that source again produces a fresh observation with a higher sequence; it does not restore the discarded payload. Still-selected sources retain their pending observations.

Polling allocates session IDs only for selected sessions or explicit future subscriptions. The local identity and project maps each hold at most 4,096 entries. At that limit, known selected sessions keep reporting activity and discovery reports a partial result; future sessions that cannot receive an ID are skipped. Use a separate state directory to observe additional sources. Observation of a session's new directory does not allocate an enrollable project choice.

An explicitly named `--credential-env` variable is consumed by that CLI invocation before launching any child process. Harness discovery and the detached observer inherit the other source authentication and configuration variables, but not that enrollment secret.
