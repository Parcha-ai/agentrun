---
name: agentrun-create
description: Guide a person through choosing or describing an AgentRun agent, reviewing its configuration and creating it on a local, self-hosted or hosted server. Load at the create-agent stage; partner claims apply only on a supported hosted server.
metadata:
  version: "2.1.1"
---

# Guided agent creation

Use this workflow in AgentRun Build and in the person's coding agent. Load it when the person reaches the create-agent stage or asks to configure an agent for partner credits. Keep unrelated onboarding, connection setup and observation tasks in their existing workflows.

Keep the loaded skill version and SHA for this task. Do not change instructions mid-plan because a newer release appears. A new task can check for updates before loading; a resumed task uses its saved version. If that version is unavailable or fails verification, stop and report that instead of silently substituting another version.

Read the adapter for the actual host: [AgentRun Build](references/build-host.md) when it supplies the named Build tools, or [coding agent](references/coding-agent.md). The coding adapter checks the selected server's capabilities and routes local and self-hosted creation to [the native server adapter](references/local-server.md). Use only tools the host actually exposes.

Partner claims are an optional hosted extension. Local and self-hosted servers use the same questions and configuration review without offers, funding, hosted plans or claim endpoints. A public address, a remote computer or a model gateway does not make a server hosted. Require the selected server's positive hosted capability and a successful authenticated onboarding catalog before promoting credit offers or offering claims; use the adapter's checks. A failed discovery is not evidence of eligibility or a reason to change servers.

Preserve the caller's continuation intent. A request to create a new agent follows the whole workflow. A **credit-only handoff** is supported only by a hosted server with claims. Use the already chosen agent's reviewed definition, harness, model, computer and tools, explicitly confirm that plan and handle the relevant browser claims. Do not propose a replacement agent or start another build. Return to the caller's deployment flow after the claim step; do not choose **Continue building** for a credit-only handoff. On local or self-hosted servers, explain that partner claims are unavailable there and return to the caller without creating anything.

## Guide the choices

Use `AskUserQuestion` throughout the guided flow whenever that tool is available. Use the host's equivalent structured multiple-choice tool when its current mode supports one; otherwise ask the same short question in text and wait. Ask one consequential question at a time, with two or three specific options, a short description of each, and a way to give a custom answer. Mark a recommendation only when the user's goal supports it. Never silently choose it.

Read the conversation and supplied brief first. Reuse every answer already given. Skip a question whose answer is explicit; a complete brief can go directly to preparation. Ask about the result the person wants, not implementation jargon. Ask additional focused questions when their answers change the agent's output, access, schedule or authority. Do not turn this into a fixed questionnaire.

### Show live hosted credits with the options

On a supported hosted server, read the authenticated live catalog **before presenting agent-use-case or example choices**. Make relevant free credits visible to the person in each option's description or offer footer, not just in a tool response or a later plan review. Lead with the agent's result, followed by a concise line such as “<amount and currency> in free <partner> credits after confirming an eligible plan.” If the question tool has little room, show the offer lines immediately before the question and identify the corresponding options. Mention once that availability and account verification apply; this is an offer, not a grant or a claim action.

Use only live offer amounts, currency, partner identities and account status. Follow the catalog's category/example associations and the example's actual proposed model, computer and paid tools. A category can show several relevant partners, but explain that they apply to its matching examples or configurations, not every agent in the category. Never treat an API protocol prefix, fallback model or category label as provider usage. List partner amounts separately; do not add them into an interchangeable balance or promise that they cover another provider's charges.

Promote only offers the catalog reports as currently available to this account within its limits and not already claimed. Disclose limited availability when reported. Do not advertise claimed, sold-out, coming-soon, unavailable or unknown-status offers as new free credits. An already-claimed offer can be identified as claimed without promising an unverified remaining balance. If amount, association or status is missing, omit that reward and explain the missing information only when useful; never invent an amount or turn failed discovery into an offer.

Always surface the live catalog's `provider: "cash"` offers separately as **general AgentRun credits**, including for custom agents and before their configuration is known. Cash does not need a model, computer or tool-provider match and must not be filtered out by category or template associations. Show each returned amount when known and its current account status; claimed, unavailable, over-cap or unknown means a status line, not a new-credit promise or claim action. If a successful catalog supplies no cash offer, say so plainly without inventing an amount. Failed discovery still establishes no offer. General credits and partner credits remain separate amounts.

Apply the same presentation to custom ideas once their actual proposed providers and tools are known. Match partner offers using the API's actual configuration and resolved provider/offer associations, and recheck them when that configuration changes; a custom agent needs no marketplace template to qualify. A generic “Describe my own agent” option can say that matching partner credits will be checked after configuration, while already showing the live general-credit status. Keep a known choice: if the person already selected their agent or supplied a brief, surface its verified relevant offers before the next unanswered question or plan review instead of restarting the menu. Local and self-hosted flows omit this offer presentation entirely.

### Ask only for missing decisions

1. **Agent use case.** Read the selected server's capabilities and available templates; read offer status only when hosted claims are supported. If the person has not chosen a direction, ask what they want an agent to accomplish. Use the hosted catalog's current categories and labels; otherwise offer Coding, Media, GTM, Productivity, or More for anything else. Offer the most relevant choices for their brief plus a custom answer. A supplied use case is already an answer. On the hosted path, include the verified relevant offer lines with these choices. Partner offers support examples; they do not determine the goal or unlock credits.
2. **Suggested or custom agent.** If the intended result is still open, offer two relevant, currently supported examples and “Describe my own agent,” with one sentence about each result and its verified relevant hosted offer lines. A custom goal has the same eligibility rules as a suggestion. Preserve the chosen template identity when using one.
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

The hosted catalog's category IDs, labels, `skill_name` and `starter_ids` take precedence over the native defaults above. Its `use_cases`, when supplied, lists the offered use cases in order; offer only those. When it omits that field, derive supported examples from its `starter_ids` and actual template metadata. Keep the original category ID in host tool calls. A catalog can name `generative-ai`, `research` or `personal-automation`; the adapter resolves those to the corresponding pinned Media, More or Productivity module without replacing the person's goal or the server's examples.

An existing conversation or older client can supply `model`, `sandbox`, or `data`. Keep that expressed constraint and use its supplied example IDs; do not ask the person to repeat it or replace the task's pinned instructions. Use-case selection itself is never confirmation or eligibility evidence. Keep scheduling, private data access and external actions as explicit decisions; an on-demand example does not promise an active automation.

## Prepare and confirm the plan

Prepare the selected goal, instructions, template or custom configuration, harness, model, computer and exact tools through the applicable adapter. Local and self-hosted creation reviews a native template dry-run or the exact native definition to save; it needs no hosted plan ID. Hosted Build prepares a server-owned plan and revision. Use actual catalog identities and supported defaults. Resolve missing access and disclose any runnable-state blockers.

Show the exact configuration in plain language: the title and description, what it will do, its inputs and outputs, harness, model and compute, access and action limits, any triggers and any missing setup. Include relevant offers only on the supported hosted path. Ask for an explicit choice through the host's supported confirmation surface. Use the actual host action. **Confirm this plan** confirms the exact reviewed configuration (and returned revision for hosted plans), unlocks eligible hosted offers and does not authorize creation; wait for the person to choose the host's continuation action before building. A host that explicitly offers **Confirm and build** can combine those two permissions for a new agent; do not ask for a second continuation after that choice. Offer **Change the plan** in either case. A credit-only handoff uses confirmation only and never starts a build. Choosing a category, selecting an example or asking for credits is not this confirmation.

Wait while an answer is pending. Never confirm on the person's behalf or interpret silence as acceptance. A material change needs a new review and confirmation. Reread stale revisions before continuing; after an ambiguous write, use the adapter's read and idempotency support instead of blindly repeating it.

## Hosted claims, when supported

Skip this section entirely for local and self-hosted servers. On a supported hosted server, the server derives qualifying partners from the actual configuration. A provider label or fallback model is not proof of eligibility, and one partner's credits do not pay another partner's charges.

After the server reports the exact plan as confirmed, read current offer status and match the plan's returned offer IDs for partners, while retaining the general-credit status independently of provider matching. For each eligible, unclaimed offer with a returned `claim_url`, show its provider or general-credit label, live USD amount and that direct claim link. Cash claims also wait for this exact-plan confirmation. When the server supplies a confirmed plan's combined `claim_url`, it can open those relevant offers together. Use URLs exactly as returned: never construct a claim URL from an ID, substitute a generic `confirm_url`, or label a review page as a direct claim. Do not present claimed, unavailable, over-cap or unknown offers as new credits to claim. If an older server returns no direct claim URL, label its returned `confirm_url` clearly as **Review plan and available credits** and explain that the server has not supplied a direct claim link; do not promise that a claim is available.

The person follows the link and completes the normal claim controls and any phone or card verification. Do not enter verification details, submit a claim, add funds or start paid work on their behalf. Reread offer status before saying credits were granted. Availability, lifetime limits and verification remain authoritative; plan confirmation unlocks eligible offers but does not guarantee a grant.

## Create and report

After **Confirm and build**, use the adapter to save the exact reviewed configuration at once; do not ask the person to continue again. A plan confirmed without build authorization is continued only when the person chooses the host's build or deployment continuation. Claiming is optional and never required to start an already authorized build. Hosted Build uses the confirmed plan ID and revision; local and self-hosted creation uses the reviewed native template or definition. Preserve instructions, harness, model, computer and tools, and honor ordinary connection and permission checks. Creating an agent, activating a trigger and starting a run are distinct decisions; do not create a template's enabled triggers without including that effect in the user's explicit confirmation.

Read the saved agent and report its actual title, description, harness, model, compute, real console link and draft/activation state, with unresolved setup. Distinguish a reviewed configuration, confirmed plan or pending build from a created and runnable agent. Keep the same workflow pin through these steps; begin a new task explicitly before adopting a newer release.
