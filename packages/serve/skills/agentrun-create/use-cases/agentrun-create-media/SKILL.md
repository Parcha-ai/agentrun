---
name: agentrun-create-media
description: Guide the creation of an AgentRun agent that produces images, video or audio. Use for the Media onboarding category and equivalent custom media-agent requests.
metadata:
  version: "2.2.0"
---

# Create a media agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the use case

Media is already selected. Read the person's brief and the category's `use_cases` and `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If the output is still open, offer the listed use cases and a custom answer:

- **Image:** generate images from a brief. Use `quick-image` for one image from a description, `photo-shoot` to turn one photo of the person's product into a set of lifestyle scenes, or `brand-kit` to draft a starter brand kit (palette, fonts, voice and sample images) from their own homepage.
- **Video:** produce a short video. Use `explainer-video` to turn a document into a short explainer with a made-up presenter, `launch-video` to turn a product or release page into a launch video, or `news-show` for a narrated news video around chosen topics. A video deliverable is not complete as audio alone.
- **Audio:** turn supplied material into a narrated audio segment with `narrated-snippet`.
- **My own agent:** describe a different content workflow.

Describe what each agent produces, not its credit provider. If they already chose an output, skip this question. A custom output needs compatible tools from the current catalog; the Media category alone does not establish that a particular generation model is available.

## Shape the agent

Ask only for consequential details still missing, one question at a time, with concrete choices and free text:

1. **Source material:** their own brief or files, specified sources, or research on chosen interests. For a research-backed show, establish the topics and sources before describing it as personalized.
2. **Deliverable:** a short audio briefing, a longer narrated episode, or a custom format. For an image or video agent, ask for the output format, intended use and relevant visual references instead of audio-specific questions.
3. **Style and audience:** concise factual reporting, an explanatory presentation, or their own style. Reuse any supplied tone, language and length.
4. **Delivery:** an on-demand artifact, a proposed recurring briefing, or another destination. Distinguish producing a file from publishing or sending it; record any requested cadence without silently enabling a schedule.

When the person names a generation model ("Nano Banana 3", "Veo 3.1"), find its exact id with their own words before saying it is unavailable: `GET /v2/settings/fal/models?q=<words>` on a server that runs fal, or, on a hosted server, the `fal` source of its tool catalog (`GET /v2/tools/catalog?source=fal&q=<words>`, or its `tools_catalog` MCP tool). Grant `fal` and add the listed id to `tool_settings.fal.models`; the agent's fal tool makes a job only on a model its definition lists. A catalog that is still loading or busy says when to read it again: search again then before concluding a model is missing. Describe a model's price as the listing gives it: a `price_usd` is the server's price of one job; a tool catalog price is per fal unit (`unit`: an image, a megapixel, a second), and the job's input decides how many units it uses; with neither, the listing's `pricing` says how each job is priced when it runs. Never present a per-unit price as a fixed price per run.

Preserve supplied factual material and distinguish sourced facts from generated narration. Do not turn a voice reference into an assumption that the person wants voice cloning. If publishing, source access or a generation tool needs setup, carry that requirement into the plan instead of inventing a working connection.

## Return to the shared flow

Summarize the source-to-output workflow, audience, format, style, destination and any requested cadence. Retain the selected template identity or clearly describe the custom agent. Use actual model, harness, compute and tool choices from the shared catalog; choose them for the output. Return this brief to `agentrun-create` for the exact plan and, only on a supported hosted server, its applicable offers.
