---
name: agentrun-create
description: Guide a person through choosing or describing an AgentRun agent, reviewing its configuration and creating it on a local, self-hosted or hosted server. Load at the create-agent stage; partner claims apply only on a supported hosted server.
metadata:
  version: "2.4.3"
---

# Guided agent creation

Use this workflow in AgentRun Build and in the person's coding agent. Load it when the person reaches the create-agent stage or asks to configure an agent for partner credits. Keep unrelated onboarding, connection setup and observation tasks in their existing workflows.

Keep the loaded skill version and SHA for this task. Do not change instructions mid-plan because a newer release appears. A new task can check for updates before loading; a resumed task uses its saved version. If that version is unavailable or fails verification, stop and report that instead of silently substituting another version.

Read the adapter for the actual host: [AgentRun Build](references/build-host.md) when it supplies the named Build tools, or [coding agent](references/coding-agent.md). The coding adapter checks the selected server's capabilities and routes local and self-hosted creation to [the native server adapter](references/local-server.md). Use only tools the host actually exposes.

Partner claims are an optional hosted extension. Local and self-hosted servers use the same questions and configuration review without offers, funding, hosted plans or claim endpoints. A public address, a remote computer or a model gateway does not make a server hosted. Require the selected server's positive hosted capability and a successful authenticated onboarding catalog before offering claims; use the adapter's checks. A failed discovery is not evidence of eligibility or a reason to change servers.

Preserve the caller's continuation intent. A request to create a new agent follows the whole workflow. A **credit-only handoff** is supported only by a hosted server with claims. Use the already chosen agent's reviewed definition, harness, model, computer and tools, explicitly confirm that plan and handle the relevant browser claims. Do not propose a replacement agent or start another build. Return to the caller's deployment flow after the claim step; do not choose **Continue building** for a credit-only handoff. On local or self-hosted servers, explain that partner claims are unavailable there and return to the caller without creating anything.

## Guide the choices

Use `AskUserQuestion` throughout the guided flow whenever that tool is available. Use the host's equivalent structured multiple-choice tool when its current mode supports one; otherwise ask the same short question in text and wait. Ask one consequential question at a time, with two or three specific options, a short description of each, and a way to give a custom answer. Mark a recommendation only when the user's goal supports it. Never silently choose it.

Read the conversation and supplied brief first. Reuse every answer already given. Skip a question whose answer is explicit; a complete brief can go directly to preparation. Ask about the result the person wants, not implementation jargon. Ask additional focused questions when their answers change the agent's output, access, schedule or authority. Do not turn this into a fixed questionnaire.

1. **Agent use case.** Read the selected server's capabilities and available templates; read offer status only when hosted claims are supported. If the person has not chosen a direction, ask what they want an agent to accomplish: Coding, Media, GTM, Productivity, or More for anything else. Offer the most relevant choices for their brief plus a custom answer. A supplied use case is already an answer. Partner offers can support an example; they do not determine its goal or unlock credits.
2. **Suggested or custom agent.** If the intended result is still open, offer two relevant, currently supported examples and “Describe my own agent,” with one sentence about each result. A custom goal has the same eligibility rules as a suggestion. Preserve the chosen template identity when using one.
3. **Useful specifics.** Ask focused follow-ups about the input, desired result, audience and limits that are still missing. For example: “A daily digest, a weekly report, or on demand?”; “Summarize findings, suggest changes, or make approved changes?”; “Which repository, document, or topic should it use?” Accept free text. Stop after sufficient detail; do not ask about choices already provided.
4. **Access and boundaries.** Explain the relevant connection or tool access. Use the platform's connection flow; never ask for API keys or passwords in chat. Keep read-only versus action-taking scope explicit. A plan does not grant tool access, authorize a paid run, or replace endpoint consent.

Load the selected use-case skill from this task's same verified release before offering its examples or follow-up questions. Use the table below, or the hosted catalog's `skill_name` and `starter_ids`; the host adapter supplies the loader. If its instructions are already supplied, continue with them. Load only the selected module into the conversation, while retaining the shared workflow pin. Example IDs are candidates, not promises that every server supplies them: inspect the actual template and its required tools before offering it. If none fit, guide a supported custom agent. Each module guides its own useful questions; this shared workflow owns review, confirmation and continuation.

| Category | Its use cases | Shared skill |
| --- | --- | --- |
| Coding | Code review, Debug | `agentrun-create-coding` |
| Media | Image, Video, Audio | `agentrun-create-media` |
| GTM | Enrichment, Market research, Company brief | `agentrun-create-gtm` |
| Productivity | One list of examples | `agentrun-create-productivity` |
| More | Everything else | `agentrun-create-more` |

A hosted catalog's `use_cases` lists, in order, the use cases a category offers right now; offer only those.

An existing conversation or older client can supply `model`, `sandbox`, or `data`. Keep that expressed constraint and use its supplied example IDs; do not ask the person to repeat it or replace the task's pinned instructions. Use-case selection itself is never confirmation or eligibility evidence. Keep scheduling, private data access and external actions as explicit decisions; an on-demand example does not promise an active automation.

## Prepare and confirm the plan

Prepare the selected goal, instructions, template or custom configuration, harness, model, computer and exact tools through the applicable adapter. Local and self-hosted creation reviews a native template dry-run or the exact native definition to save; it needs no hosted plan ID. Hosted Build prepares a server-owned plan and revision. Use actual catalog identities and supported defaults. Find a tool or generation model the person names by searching the server's tool catalog with their words, and a language model in the selected harness's models in the server's capabilities; call either unavailable only when that list, read whole, lacks it. Resolve missing access and disclose any runnable-state blockers.

An agent that a trigger or schedule runs has no person to answer it mid-run. When it has an output schema, its instructions say how every run ends: with the schema's JSON block, also when a tool failed or nothing new turned up (empty lists, carried fields passed on), reporting only what the run's tool results show and never an item, a send or an identifier they do not. They also tell it not to stop to announce a plan or ask a question, because a turn that ends without a tool call is read as its answer.

Show the exact configuration in plain language: the title and description, what it will do, its inputs and outputs, harness, model and compute, access and action limits, any triggers and any missing setup. Include relevant offers only on the supported hosted path. Ask for an explicit choice through the host's supported confirmation surface. For a new agent, a host that asks in words offers **Confirm and build** or **Change the plan**. A hosted plan card names its own action, which reads differently when the person must claim credits or verify first, or when the plan edits an existing agent: name it as the plan's `review.label`, never from memory. When the person can build, one answer confirms the exact reviewed configuration (and returned revision for hosted plans) and starts creating the agent from it. On a hosted server the build can wait for the person first, when the plan card says so (the plan's `review.requires_credits`, where the server returns it): it needs credits, or verification first, and confirming does not build. The person completes that step on the plan card, which then starts the build itself; never ask for another press or start a second build. When the person funded or verified elsewhere, the card offers **Continue building**. For a credit-only handoff it is **Confirm this plan** or **Change the plan**, and nothing is built. Choosing a category, selecting an example or asking for credits is not this confirmation.

Wait while an answer is pending. Never confirm on the person's behalf or interpret silence as acceptance. A material change needs a new review and confirmation. Reread stale revisions before continuing; after an ambiguous write, use the adapter's read and idempotency support instead of blindly repeating it.

## Hosted claims, when supported

Skip this section entirely for local and self-hosted servers. On a supported hosted server, the server derives qualifying partners from the actual configuration. A provider label or fallback model is not proof of eligibility, and one partner's credits do not pay another partner's charges. After the server reports the exact plan as confirmed, show its browser continuation and eligible offers: the host's plan card, or the exact `confirm_url` the server returned. Never compose a link or copy an ID into one. When the plan card says the build is waiting for credits or verification, that step is required before it builds; never call it optional then. Otherwise claiming is optional and never holds up the build. The person uses the normal claim controls and completes any phone or card verification. Do not enter verification details, submit a claim, add funds or start paid work on their behalf. Reread offer status before saying credits were granted. Availability, lifetime limits and verification remain authoritative; plan confirmation unlocks eligible offers but does not guarantee a grant.

## Create and report

After the person confirms the plan for creation (the plan card's action on a hosted server, or their explicit answer elsewhere), use the adapter to save the exact reviewed configuration at once; do not ask the person to continue again. A hosted plan confirmed earlier without a build is continued only when the person chooses the card's continue action. Hosted Build uses the confirmed plan ID and revision; local and self-hosted creation uses the reviewed native template or definition. Preserve instructions, harness, model, computer and tools, and honor ordinary connection and permission checks. Creating an agent, activating a trigger and starting a run are distinct decisions; do not create a template's enabled triggers without including that effect in the user's explicit confirmation.

Read the saved agent and report its actual title, description, harness, model, compute, real console link and draft/activation state, with unresolved setup. Distinguish a reviewed configuration, confirmed plan or pending build from a created and runnable agent. Keep the same workflow pin through these steps; begin a new task explicitly before adopting a newer release.
