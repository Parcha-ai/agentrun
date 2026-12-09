---
name: agentrun-create-generative-ai
description: Guide the creation of an AgentRun agent that produces audio, images, video or other generated content. Use for the generative AI onboarding option and equivalent custom media-agent requests.
metadata:
  version: "1.1.1"
---

# Create a generative AI agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

On a supported hosted server, use the shared workflow's live-credit presentation before asking for a choice: include relevant current partner amounts in each supported option's description. Lead with the agent's result. Apply the same rule to a custom idea once its actual configuration is known; never attach every category offer to it. Reuse a known choice and show its relevant offers before the next unanswered question. This promotion does not confirm a plan or claim credits.

## Choose the result

Generative AI is already selected. Read the person's brief and the available template catalog. If the result is still open, offer two supported examples and a custom answer:

- **Narrated briefing:** turn supplied material into a short audio segment, using the `narrated-snippet` example when available.
- **News video:** produce a short narrated news video around chosen topics, using `news-show` when available. Its finished deliverable is a video; audio alone is not completion.
- **My own agent:** describe a different output, such as images, video or another content workflow.

Describe what each agent produces first, with its relevant live hosted free-credit offer line alongside the result. If they already chose an output, skip this question. A custom output needs compatible tools from the current catalog; a media category alone does not establish that a particular generation model is available.

## Shape the agent

Ask only for consequential details still missing, one question at a time, with concrete choices and free text:

1. **Source material:** their own brief or files, specified sources, or research on chosen interests. For a research-backed show, establish the topics and sources before describing it as personalized.
2. **Deliverable:** a short audio briefing, a longer narrated episode, or a custom format. For an image or video agent, ask for the output format, intended use and relevant visual references instead of audio-specific questions.
3. **Style and audience:** concise factual reporting, an explanatory presentation, or their own style. Reuse any supplied tone, language and length.
4. **Delivery:** an on-demand artifact, a proposed recurring briefing, or another destination. Distinguish producing a file from publishing or sending it; record any requested cadence without silently enabling a schedule.

Preserve supplied factual material and distinguish sourced facts from generated narration. Do not turn a voice reference into an assumption that the person wants voice cloning. If publishing, source access or a generation tool needs setup, carry that requirement into the plan instead of inventing a working connection.

## Return to the shared flow

Summarize the source-to-output workflow, audience, format, style, destination and any requested cadence. Retain the selected template identity or clearly describe the custom agent. Use actual model, harness, compute and tool choices from the shared catalog; choose them for the output. Return this brief to `agentrun-create` for the exact configuration review, with offers only on a supported hosted server.
