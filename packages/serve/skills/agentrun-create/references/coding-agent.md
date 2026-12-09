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

The hosted capability alone is insufficient to promote credit offers or offer claims: the authenticated catalog below must also succeed and return actual eligible offer/continuation data. A hosted server lacking this extension can still support ordinary native creation through its advertised API, with claims omitted; do not invent hosted plan endpoints. Local and self-hosted users never need a hosted account or credits to reach configuration review.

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

Before asking for a category or example choice, present its relevant live free-credit offers using the shared workflow's presentation rules. Join category `offer_ids` and example offer/configuration associations to the response's `offers`; use each offer's `amount_usd`, `provider` or `display_name`, `display_state`, `claimed` and `within_my_cap`. Promote only unclaimed offers with `within_my_cap: true` and `display_state: available` or `few_left`; mark the latter's limited availability. Format the returned amount as USD without substituting a remembered amount. Missing or empty offers do not authorize a credit promise. Show these lines in the question's option descriptions or immediately before it, not only in catalog output. Preserve known answers and show any applicable offers before the next unanswered question; claiming still waits for explicit exact-plan confirmation.

Read `provider: "cash"` directly from the full `offers` list, separately from category or template associations, and always show its general AgentRun credit status as the shared workflow requires. If none is returned, say the catalog supplies no general cash offer. For a custom agent, match partner offers to the actual proposed configuration and the prepared response's resolved `providers` and `offer_ids`; refresh the catalog when configuration changes. A missing template ID does not exclude custom configurations or the cash offer.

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

Once the read or confirm response reports the exact revision confirmed, re-read the catalog and join the plan's `offer_ids` to its live partner `offers`, retaining cash status separately. Present eligible partner and general-credit offers' returned `claim_url` values with each label and `amount_usd`, or the confirmed plan's returned combined `claim_url`. Follow these direct links for the person's browser claim controls; do not synthesize URLs or send a generic `confirm_url` as a claim link. Use the shared older-server review fallback only when no direct claim URL is supplied. Re-read the catalog to verify `claimed`; do not automate verification or redemption.

For a credit-only handoff, use the caller's reviewed configuration without asking for a new agent or changing its harness, model or compute. Stop at the browser claim controls and return its confirmed plan/status to the original deployment workflow; do not call the builder or choose **Continue in Build**. If an existing saved agent is the target, retain its current `target_agent_id` and `base_revision` when preparing the plan.

For a new-agent creation handoff, once the person continues, use the authenticated hosted build route `POST /api/v2/agents/build`, with `domain`, the complete brief in `context`, `depth: "standard"` unless they requested deeper work, and `confirmed_plan_id` plus `confirmed_plan_revision`. Preserve all canonical settings and earlier answers. Poll the returned job ID and report the actual agent link and state. Do not create an empty agent or run it as a substitute for the builder.
