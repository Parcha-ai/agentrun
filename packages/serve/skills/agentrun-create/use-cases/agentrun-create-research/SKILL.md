---
name: agentrun-create-research
description: Guide the creation of an AgentRun agent for sourced research, evidence comparisons, data analysis or a custom investigation. Use for the research onboarding option.
metadata:
  version: "1.1.1"
---

# Create a research agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

On a supported hosted server, use the shared workflow's live-credit presentation before asking for a choice: include relevant current partner amounts in each supported option's description. Lead with the agent's result. Apply the same rule to a custom idea once its actual configuration is known; never attach every category offer to it. Reuse a known choice and show its relevant offers before the next unanswered question. This promotion does not confirm a plan or claim credits.

## Choose the result

Research is already selected. Read the person's question and the available template catalog. If the intended investigation is open, offer two supported examples suited to their input and a custom answer:

- **Evidence review:** a cited synthesis around a question, using `literature-review` when available.
- **Data or repository investigation:** use `csv-analyst` for a direct public HTTPS CSV URL or `repo-investigator` for a public codebase question, according to the input they actually have. Private data or repositories require a separately supported custom workflow.
- **My own agent:** describe a different investigation or comparison.

If the person already supplied a complete research question, skip the example menu. For visual or desktop research, use a compatible current example only after establishing what should be inspected; a desktop tool is not the research objective.

## Shape the agent

Ask for missing decisions that affect usefulness:

1. **Question and decision:** what should the findings help answer or decide? Offer a focused comparison, a landscape overview, or a custom investigation when that distinction remains open.
2. **Evidence:** public sources, supplied documents/data, or an authorized connected source. Ask for a time window, geography or source restriction only when it affects the result.
3. **Deliverable:** a concise cited brief, a comparison table with recommendations, or a custom artifact. Reuse the audience and format already given.
4. **Depth and recurrence:** clarify breadth or a monitoring cadence when requested; do not infer an ongoing scheduled task from a one-off research question.

Carry source attribution, dates and material uncertainty into the agent's instructions. Separate evidence from inference and conflicting findings from missing information. For data analysis, preserve supplied units and definitions, and ask about a missing interpretation only when the output depends on it. Use connections the person can authorize; do not imply access to private sources from the category selection.

## Return to the shared flow

Summarize the question, scope, evidence sources, output, depth and any cadence. Retain the fitting template identity or custom brief. Return to `agentrun-create` to select a supported model, harness, compute and exact tools and review the configuration, including offers only on a supported hosted server.
