# Coding-agent adapter

Use the already selected server and credentials. Do not extract credentials from another client's MCP configuration or switch to Cloud because a tool or model is missing. A working MCP connection does not authenticate a REST helper. Use only operations the installed host actually exposes.

## Pin the shared instructions

Resolve this package's shared workflow without a server or API credential:

```sh
agentrun skill read --name agentrun-create
```

Read the returned immutable `path`; retain its `release`, `version`, `sha256` and `bundle_sha256` for the task. `bundle_sha256` here identifies the OSS creation bundle. Resolve the selected module with the same pin:

```sh
agentrun skill read --name agentrun-create-coding --revision <bundle_sha256>
```

Substitute the selected skill name from the core's table. A directly invoked use-case skill loads `agentrun-create` with its own release's revision first. Read only the selected module and applicable adapter. A resumed task uses its saved revision, never the current CLI's newer instructions. If an old CLI has no `skill read`, update through the normal AgentRun installation flow or read the complete `agentrun-create` directory from the selected server's `/skills/agentrun-create/manifest.json`, verifying its listed hashes and aggregate before keeping a local copy. Do not treat an HTML fallback as a skill. Never fetch mutable `main` during an active plan.

Use `AskUserQuestion`, the coding host's supported structured equivalent, or concise text choices when no question tool is available. Reuse earlier answers and wait for required choices. The same use-case questions apply on every server.

## Select the server adapter

Set `BASE` to the chosen AgentRun API base ending in `/v2`. Reuse the caller's selected base, account and login; explicitly pass that base on every native command so a local default cannot redirect the task.

```sh
agentrun server capabilities --base-url "$BASE"
```

Read the actual JSON response. Conflicting explicit fields (for example `backend: "local"` with `hosted: true`, or `backend: "hosted"` with `hosted: false`) leave classification unresolved: report the conflict before any hosted operation.

- `backend: "local"` selects [local-server.md](local-server.md), even at a public HTTPS address. Skip all hosted onboarding, offer and claim calls. Neither remote compute nor a model gateway changes this classification.
- `backend: "hosted"` or `hosted: true` selects the hosted path below only when the fields agree. An explicit `backend: "local"` never enables claims. Contradictory fields need clarification from the server before any hosted mutation.
- An unavailable, unauthorized or unrecognized capability response means classification is unresolved. Report the specific failure and finish connection setup; do not infer hosted support from the hostname, loopback or a failed request.

The hosted capability alone is insufficient to offer claims: the authenticated catalog below must also succeed and return actual eligible offer/continuation data. A hosted server lacking this extension can still support ordinary native creation through its advertised API, with claims omitted; do not invent hosted plan endpoints. Local and self-hosted users never need a hosted account or credits to reach configuration review.

## Hosted transport and claims

Use the chosen server's supplied Console and API origins. Read that Console's `/agentrun-skills/SKILL.md` and `references/setup.md` for its supported authentication and REST helper installation. The OSS CLI token is not automatically the hosted helper's personal API credential. Reading the shared OSS skills requires neither. If the helper cannot authenticate, use the supplied Console's Build flow and report that the CLI handoff is pending.

Pin the installed helper's immutable release path and bundle hash through its `skill --name agentrun-create` command. This is a transport pin; continue using the OSS workflow already loaded. Never replace an active workflow because the hosted helper carries newer instructions. In the commands below, `<pinned-release>` is that verified helper release, and `<api-origin>` belongs to the same selected hosted server.

Read live choices and account scope:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action catalog
```

The result names `principal`, `user_id`, funding `workspace_id`, `can_confirm`, categories, examples, live offers and browser continuation. A workspace-only credential cannot confirm personally; use its browser continuation. If REST access is missing, offer supported API setup or the supplied console's `/build?view=onboarding`.

Use the OSS module already pinned for this task when a category is selected; do not reload a different workflow from the hosted helper. Its `starter_ids` narrow the actual hosted examples. The helper's release hash pins the transport independently of the OSS workflow hash.

Write the plan to a local JSON file using `title`, optional `description`, and `configuration`: `name`, `instructions`, optional `model` and `harness`, optional `computer` (`kind`, ordered `providers`), `tools`, optional `template_id`, and `parameters`. For a revision, add `plan_id` and `expected_revision`.

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action prepare --body-file plan.json
```

After the person explicitly confirms the exact canonical revision, write `{"expected_revision": <revision>}` to a local file and record that answer:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action confirm --plan-id <plan-id> --body-file confirmation.json --user-confirmed yes
```

The flag attests to the person's answer; it never replaces asking. Read after uncertain writes or before handling a stale revision:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action read --plan-id <plan-id>
```

Open the returned `confirm_url` for the person's normal browser claim controls. Re-read the catalog to verify `claimed`; do not automate verification or redemption. For a credit-only handoff, use the caller's reviewed configuration without asking for a new agent or changing its harness, model or compute. Stop at the browser claim controls and return its confirmed plan/status to the original deployment workflow; do not call the builder or choose **Continue in Build**. If an existing saved agent is the target, retain its current `target_agent_id` and `base_revision` when preparing the plan.

For a new-agent creation handoff, once the person continues, use the authenticated hosted build route `POST /api/v2/agents/build`, with `domain`, the complete brief in `context`, `depth: "standard"` unless they requested deeper work, and `confirmed_plan_id` plus `confirmed_plan_revision`. Preserve all canonical settings and earlier answers. Poll the returned job ID and report the actual agent link and state. Do not create an empty agent or run it as a substitute for the builder.
