---
packages: @parcha/agentrun, @parcha/agentrun-client, @parcha/agentrun-computer, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel, @parcha/agentrun-serve, repo
kind: breaking
---
Offer AgentRun Cloud first in setup, followed by Deploy locally and Self Host. Group personal servers and hosting
providers under Self Host, keep destination labels consistent across the setup skill and getting-started guides,
and describe temporary local sessions without changing the destination order.

Codex setup capture accepts a model-catalog freshness renewal during export when only its validated `fetched_at` timestamp advances within the capture window. Both reads must remain stable with the same file identity, size and permissions; every other catalog byte, account-policy check and source setting remains unchanged.

Operators can enable environment-backed per-run Composio provisioning on the full server while retaining source deployment. The API token can save only the fixed environment-key reference and per-run mode, with existing toolkit, action, price and auth-config validation. Owner-owned rows and secrets remain protected. Token-owned per-run connectors verify each supplied account belongs to its user and is active before runs or follow-ups, including after provisioning is disabled.

Accounts-off servers can explicitly delegate individual tool approval decisions to a trusted backend with `AGENTRUN_HOST_APPROVALS=1`; configured operator tokens can answer each parked call once, while console cookies, API keys and run credentials retain no approval authority. Workspace-required tokens answer only their named workspace's runs, and the workspace capability advertises the route only while delegation is enabled.

Deploy selected local Claude Code, Codex and Pi setups with `agentrun deploy PROJECT --from RUNTIME --to DESTINATION`.
The hosted compatibility manifest names every route used during upload, including connector import and source sync.

The CLI previews and uploads agent instructions, complete authored skill assets and supported configuration,
then moves the same agent into managed execution. Application files and Git history stay in a separate Git-provider
connection; the selected source folder supplies configuration context. `connect --from` stops after upload; `deploy --connected` preserves
an existing connection's identity. Private journals preserve upload bytes and identifiers across retries, and Cloud
workspace checks prevent reusing a connection in a different workspace.
`deploy --connected` uses a saved connector credential only when its private journal matches the selected base URL
and workspace as well as the agent, connector and target IDs.

Destinations advertise agent-only setup support in the versioned source-deployment capability. Legacy project
snapshots and journals require an explicit migration and cannot be replayed by the agent-only CLI. Pending imports cannot run or be edited until
Move succeeds. Missing model or tool accounts, unsupported source extensions or policies, and incomplete snapshots
remain explicit blockers; source credentials and conversation history are not uploaded. macOS capture requires
Python 3 for descriptor-relative reads; Linux retains its native reader. Pi skill installation is available through
`agentrun skill install --pi`.

Incomplete local captures report the affected paths and captured file, skill and tool counts without exposing held
credentials. An in-place Codex model-cache refresh is accepted only when stable reads retain identical content,
file identity and permissions; source policy and account changes still require a fresh capture.
The selected Codex metadata directory may refresh its timestamps only while its identity, size, permissions and exact
entry inventory remain unchanged; selected child files and account policy retain their independent checks.
Setup-only captures allow Git control directory timestamps to refresh while retaining directory identity, size,
permissions and exact inventory checks; Git pointers and selected configuration files remain independently verified.
Codex 0.171.0 and 0.172.0 exports recognize the verified `shell_command` and `unified_exec` model-catalogue labels as
the shell and interactive process capability. Other model-tool differences and unsupported integrations remain blockers.
One-off CLI deployment captures have a two-minute time budget for larger skill collections. Connector captures retain
their thirty-second default; file, byte and security limits apply unchanged to both paths.
On macOS, Codex system policy checks use the standard `/etc` to `/private/etc` alias only for the fixed policy paths.
Python import calls keep their response type tied to the native or deployment request variant.

Codex imports preserve the selected reasoning effort, including `max` and `ultra`, through managed Codex turns.
Verified display-only terminal preferences do not affect deployment; behavioral settings still require a mapping.
For Codex 0.172.0 managed accounts, one-off deployment can establish an empty effective policy through bounded,
read-only native configuration and account queries. Matching account custody and two matching policy reads are
required; nonempty, unknown or changing policy remains blocked, and native credentials are never exported.
Verified remote MCP wrappers retain endpoint and tool selection, while explicit integration exclusions remain visible
in the snapshot. Linked authored skills and distinct same-name skills retain their assets and source identity.
Connection onboarding returns an agent-specific setup link and workspace-bound resume arguments, preserving the
pending upload while accounts are connected. Credential-free per-run MCP equivalents require exact source evidence
and owner or token-owned authority; changing account ownership invalidates the binding.

Setup previews list each skill's canonical source and full stable ID. Explicit skill exclusions omit its complete
asset directory and retain readable source receipts through connected-agent resume. Recapture commands preserve
the reviewed selection, and a pending upload with different exclusions remains untouched until resolved.

Saved MCP server responses include an opaque `endpoint_fingerprint` without revealing the URL path or query. Clients
attesting a per-run source equivalent must send the latest fingerprint in `equivalent.endpoint_fingerprint`; missing
proof is refused, and an endpoint changed before or during binding must be read again before retrying. Existing
equivalent bindings without this proof require a new explicit connection choice. Ordinary same-endpoint bindings
keep their existing request shape.

MCP and OAuth requests honor the installed outbound proxy while retaining their checked destination IP, original TLS hostname and private-network guards. CONNECT carries a proxy-only logical hostname that AgentRun's egress proxy validates against its allowlist and complete DNS answer before dialing the exact requested IP. A failed local DNS lookup can request a bounded complete answer from the selected proxy without opening a destination connection; both sides check every address before pinned CONNECT. Proxy refusal, changed DNS, malformed replies and cancellation fail closed without redirects, direct fallback or credential forwarding.

Native setup discovery drains its JSON output before exiting, including when a coding agent reads a large inventory through a pipe. Local deployment reports known fixed capture-limit and source-change explanations while withholding arbitrary exception details. The setup skill uses Codex's asynchronous question tool when available and keeps self-hosted deployment on the source computer, authenticating through the destination's device sign-in or a private token file on stdin.

Proxy resolution records one decision for each success, refusal or cancellation, including checked addresses when available. Logs omit request paths, headers and malformed target text.

Discover and capture portable Claude Code, Codex and Pi setups through the public `deployment-source` export. Setup snapshots retain exact instructions, distinct skill identities and assets, model and reasoning settings, native policy evidence and explicit exclusions without copying application files or source credentials. Bounded POSIX file reads verify granted roots and refuse symlink escapes, concurrent changes and incomplete captures. Move refuses a destination that cannot preserve the captured reasoning setting exactly.

Capture retains a Codex skill whose declared name differs from its discovered folder, and resolves default profile directory aliases within the verified source roots before discovery. Missing skills and links outside those roots remain blockers.

Preserve imported Pi models, tool permissions and reasoning settings through ordinary destination preparation. Verified source-owned Codex runs retain the exact native reasoning effort, including max and ultra; ordinary hosted runs retain their existing adapter ceiling and public thinking choices. Unsupported models and reasoning settings remain explicit preparation blockers.

Imported setups verify their sandbox against the actual workspace storage mode before activation and before each run. A remote sandbox that cannot access a local workspace is refused before project preparation or run admission; the uploaded setup remains available for a supported destination.

Owners and operator integrations can restore an absent cache only from the exact accepted setup snapshot. Verified readback and unchanged metadata checks preserve agent identity, revisions, managed projects and unresolved review receipts.

Archil control and object calls use the server's installed proxy and TLS settings. Credentials stay on the configured endpoints, redirects are refused, and an execution with a lost response is not submitted again.

Immutable setup caches verify and transfer blobs with bounded concurrent I/O. Every blob retains exact length and digest checks; all existing content is verified before any write, failed operations settle before return, and the complete manifest is published last.

Setup-only synced computers stage file bytes and exact mode metadata without requiring storage-side execution. The first attached computer verifies the complete authored file inventory, bytes and physical modes before a claim-fenced proof permits native execution. Later claims retain their own edits without resetting the setup. Direct mounts and complete Git projects keep their verified preparation requirements.

Isolated run processes ask their trusted runner to verify the private placement receipt for its captured claim. The runner checks the live claim and lease before and after verification, returning only the placement result while storage credentials remain on the host.

Staged setup verification completes before repository checkout, which uses only a fresh synced computer. Read-only preparation refusals release their placement ownership before destination writes begin; uncertain dispatched writes remain held. Archil SDK transport deadlines cover response bodies, honor the caller's cancellation, and never repeat an uncertain execution request.

Moved setups recheck the current managed computer and storage prerequisites without regenerating their configuration. A confirmed unsupported storage preparation is a non-retryable admission refusal; uncertain execution outcomes retain their existing recovery evidence.

Local setup uploads with missing connections remain drafts of the same agent. CLI and setup skills direct users to its regular Tools settings, where badges identify missing connections and Finish setup activates the retained upload. The agent becomes Ready afterward. Optional same-agent CLI resume remains available. Application repositories remain separate from the uploaded settings and skills.

Saved setup recovery can acknowledge exact failed-run receipts under an atomic source, revision and idle-run guard. The confirmed acknowledgment is readable after a lost response. Recovery retains failed files and history without publishing a checkpoint or changing the saved setup. The reviewed source snapshot and saved project checkpoint are checked independently, and pausing future source sync does not prevent exact managed-run recovery.

Source deployments can add optional GitHub repository access through an existing per-run connector without uploading application code or changing the imported setup. Each managed revision grants only repository contents and directory listings for one reviewed repository and immutable commit, preserves the source approval policy, and refuses unsafe paths before dispatch. Source MCP deny rules apply to repository operations as well as additional catalogue tools; original source connections retain their source-name permissions when a destination connection has a different label. Pending account selection blocks deployment; explicit removal or replacement reconciles the managed definition while retaining earlier revisions. The Console displays relative-path constraints and retains them when saving unrelated agent edits.

Imported agents can select source MCP operations and add explicit destination catalogue tools without changing captured setup files, skills or native permission rules. Disabled source connections require no credentials; additional catalogue tools require approval. Draft and managed edits compare the reviewed snapshot and revision, preserve managed project checkpoints, and prevent new runs from restoring an older tool selection.

A tool-only save reuses freshly verified immutable snapshot bytes within that request and checks current destination readiness without staging unchanged setup files. Changed setup, skill bytes or non-tool configuration retains full destination preparation; later requests and runs recheck their own storage and authority.

Source status reports unsupported native capabilities before destination connection setup, using the same adapter tool mapping as final preparation. Explicit `--exclude-native subagents` captures a Cloud setup without delegated-agent tools while leaving the local source configuration unchanged.

Connected Codex setups can explicitly omit subagents only at the destination, under the reviewed snapshot and revision. The accepted choice is visible in source status and pinned into run admission while captured skills, assets, connection choices and repository bindings remain unchanged. A new source snapshot needs fresh consent, and an uncertain save is reconciled through status without automatically repeating it.

Admit new source-backed runs only against the current applied account scope and its live binding, ownership and credential guards. Ordinary instruction revisions retain their usable account scope, and accepted deliveries remain replayable without another dispatch.

Keep optional repository access separate from source connection aliases and their denied or deselected operations. Remove the exact private repository choice when its agent is deleted or purged.
