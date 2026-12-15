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

Use the chosen server's supplied Console and API origins. Before the creation questions, have the person sign in to that Console and complete `agentrun login --to "$BASE"`, unless the same account already has a working connection. Verify the workspace with `agentrun api GET /caller --base-url "$BASE"`; reuse its identity and prior answers. Device connection and planning do not require claiming credits or adding funds. If an older server blocks connection on funding, report the limitation and use its Console's creation flow while preserving the caller's continuation intent. An existing-agent deployment retains its reviewed definition and credit-only handoff; return to deployment after browser confirmation and any optional claim, without starting another build. Do not direct the person to claim first.

Read that Console's `/agentrun-skills/SKILL.md` and `references/setup.md` for the REST helper installation. The helper reuses the native AgentRun CLI's saved private credential only for the selected server's origin and native API base. It reads the credential inside the request process; never print it, copy it into chat, or request a second API key merely to continue onboarding. Explicit credentials supplied for this API origin still take precedence; another CLI login does not replace an environment override. Compare the onboarding response's authenticated identity/workspace with the verified connection before writes. If an override selects the wrong account, resolve its intentional replacement or removal within the request process and reverify, or continue in the intended Console account; never silently discard it. A scope refusal needs the actual allowed operation or browser continuation, not a new account or a claim.

A personal device credential can prepare and confirm its person's plan when it has the advertised permissions. A shared workspace credential still cannot attest to a person's confirmation and uses the normal browser continuation. If the helper cannot authenticate, follow setup.md's same-server connection guidance or use the supplied Console's Build flow and report that the CLI handoff is pending. Do not silently fall back to another saved identity after a rejected credential. Reading the shared OSS skills requires no credential.

Pin the installed helper's immutable release path and bundle hash through its `skill --name agentrun-create` command. This is a transport pin; continue using the OSS workflow already loaded. Never replace an active workflow because the hosted helper carries newer instructions. In the commands below, `<pinned-release>` is that verified helper release, and `<api-origin>` belongs to the same selected hosted server.

Read live choices and account scope:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action catalog
```

The result names `principal`, `user_id`, funding `workspace_id`, `can_confirm`, categories, examples, live offers and browser continuation. A workspace-only credential cannot confirm personally; use its browser continuation. If REST access is missing, offer supported API setup or the supplied console's `/build?view=onboarding`.

Categories are Coding, Media, GTM, Productivity and More. Each carries `skill_name`, `use_cases` (the use cases offered now, in order) and `starter_ids`. Use the OSS module already pinned for this task when a category is selected; do not reload a different workflow from the hosted helper. Its `starter_ids` narrow the actual hosted examples. The helper's release hash pins the transport independently of the OSS workflow hash.

Write the plan to a local JSON file using `title`, optional `description`, and `configuration`: `name`, `instructions`, optional `model` and `harness`, optional `computer` (`kind`, ordered `providers`), `tools`, optional `template_id`, and `parameters`. For a revision, add `plan_id` and `expected_revision`.

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action prepare --body-file plan.json
```

After the person explicitly answers **Confirm and build** (or **Confirm this plan** for a credit-only handoff) for the exact canonical revision, write `{"expected_revision": <revision>}` to a local file and record that answer:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action confirm --plan-id <plan-id> --body-file confirmation.json --user-confirmed yes
```

The flag attests to the person's answer; it never replaces asking. Read after uncertain writes or before handling a stale revision:

```sh
node <pinned-release>/scripts/cli.mjs onboarding --api-origin <api-origin> --action read --plan-id <plan-id>
```

Give the returned `confirm_url` for the person's normal browser claim controls. Claiming is optional only when the build is not waiting for credits or verification. Re-read the catalog to verify `claimed`; do not automate verification or redemption. For a credit-only handoff, use the caller's reviewed configuration without asking for a new agent or changing its harness, model or compute. Stop at the browser claim controls and return its confirmed plan/status to the original deployment workflow; do not call the builder or choose **Continue building**. If an existing saved agent is the target, retain its current `target_agent_id` and `base_revision` when preparing the plan.

For a new agent the person can build now, start the build right after the confirmation succeeds, as **Confirm and build** does in Build; do not wait for an optional claim or ask the person to continue. When the build is refused because the workspace needs credits or the person must verify first, the build waits for them: give the `confirm_url`, where the person completes that step. A claim that goes through on that card starts the build itself, so do not call the build route again for that plan. Ask the person when they are done, then find the agent among their agents and report it. Call the build route again only when no agent was built from the plan, such as after funds were added elsewhere. A plan confirmed earlier is built only when the person chooses **Continue building**. Use the authenticated hosted build route `POST /api/v2/agents/build`, with `domain`, the complete brief in `context`, `depth: "standard"` unless they requested deeper work, and `confirmed_plan_id` plus `confirmed_plan_revision`. Preserve all canonical settings and earlier answers. Poll the returned job ID and report the actual agent link and state. Do not create an empty agent or run it as a substitute for the builder.
