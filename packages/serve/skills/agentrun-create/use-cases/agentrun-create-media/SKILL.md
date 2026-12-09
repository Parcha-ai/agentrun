---
name: agentrun-create-media
description: Guide the creation of an AgentRun agent that produces images, video or audio. Use for the Media onboarding category and equivalent custom media-agent requests.
metadata:
  version: "2.1.0"
---

# Create a media agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the use case

Media is already selected. Read the person's brief and the category's `use_cases` and `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If the output is still open, offer the listed use cases and a custom answer:

- **Image:** generate images from a brief. Use `quick-image` for one image from a description, `photo-shoot` to turn one photo of the person's product into a set of lifestyle scenes, or `brand-kit` to draft a starter brand kit (palette, fonts, voice and sample images) from their own homepage.
- **Video:** produce a short video. Use `explainer-video` to turn a document into a short explainer with a made-up presenter, `launch-video` to turn a product or release page into a launch video, or `news-show` for a narrated news video around chosen topics. A video deliverable is not complete as audio alone.
- **Audio:** turn supplied material into a narrated audio segment with `narrated-snippet`.
- **My own agent:** describe a different content workflow.

Lead with what each agent produces. On supported hosted servers, show its verified relevant offers and the separate general-credit status alongside the choices, following the common workflow. If they already chose an output, skip this question. A custom output needs compatible tools from the current catalog; the Media category alone does not establish that a particular generation model is available.

## Shape the agent

Ask only for consequential details still missing, one question at a time, with concrete choices and free text:

1. **Source material:** their own brief or files, specified sources, or research on chosen interests. For a research-backed show, establish the topics and sources before describing it as personalized.
2. **Deliverable:** a short audio briefing, a longer narrated episode, or a custom format. For an image or video agent, ask for the output format, intended use and relevant visual references instead of audio-specific questions.
3. **Style and audience:** concise factual reporting, an explanatory presentation, or their own style. Reuse any supplied tone, language and length.
4. **Delivery:** an on-demand artifact, a proposed recurring briefing, or another destination. Distinguish producing a file from publishing or sending it; record any requested cadence without silently enabling a schedule.

Preserve supplied factual material and distinguish sourced facts from generated narration. Do not turn a voice reference into an assumption that the person wants voice cloning. If publishing, source access or a generation tool needs setup, carry that requirement into the plan instead of inventing a working connection.

## Return to the shared flow

Summarize the source-to-output workflow, audience, format, style, destination and any requested cadence. Retain the selected template identity or clearly describe the custom agent. Use actual model, harness, compute and tool choices from the shared catalog; choose them for the output. Return this brief to `agentrun-create` for the exact plan and confirmation; hosted offers remain subject to its live status and claim rules.
