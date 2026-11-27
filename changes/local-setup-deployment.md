---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
Deploy selected local Claude Code, Codex and Pi setups with `agentrun deploy PROJECT --from RUNTIME --to DESTINATION`.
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
