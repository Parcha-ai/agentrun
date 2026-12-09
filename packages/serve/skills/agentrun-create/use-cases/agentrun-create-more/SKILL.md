---
name: agentrun-create-more
description: Guide the creation of an AgentRun agent outside the Coding, Media, GTM and Productivity categories: research, SEO, data or repository investigation, visual review, or a custom goal. Use for the More onboarding category.
metadata:
  version: "2.1.0"
---

# Create another kind of agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

## Choose the result

The person chose **More**: their agent fits none of the other categories, or they want to see other examples. Read their brief and the category's `starter_ids` from the hosted catalog, or from the available templates on a local or self-hosted server. If the goal is open, ask what the agent should accomplish, and offer two examples that fit their brief plus a custom answer:

- **Evidence review:** a cited synthesis around a question with `literature-review`.
- **SEO audit:** inspect a website and return prioritized search improvements with `seo-audit`.
- **Data or repository investigation:** `csv-analyst` for a direct public HTTPS CSV URL, or `repo-investigator` for a public codebase question, according to the input they actually have. Private data or repositories need a separately supported custom workflow.
- **Visual review:** turn a brief into a page and review it on a desktop with `desktop-design-review`.
- **My own agent:** describe anything else.

If their goal belongs to Coding, Media, GTM or Productivity, load that category's skill from the same release instead and continue there. If the person already supplied a complete goal, skip the example menu.

## Shape the agent

Ask for missing decisions that affect usefulness:

1. **Goal and decision:** what should the findings help answer or decide? Offer a focused comparison, a landscape overview, or a custom investigation when that distinction remains open.
2. **Evidence:** public sources, supplied documents/data, or an authorized connected source. Ask for a time window, geography or source restriction only when it affects the result.
3. **Deliverable:** a concise cited brief, a comparison table with recommendations, or a custom artifact. Reuse the audience and format already given.
4. **Depth and recurrence:** clarify breadth or a monitoring cadence when requested; do not infer an ongoing scheduled task from a one-off research question.

Carry source attribution, dates and material uncertainty into the agent's instructions. Separate evidence from inference and conflicting findings from missing information. For data analysis, preserve supplied units and definitions, and ask about a missing interpretation only when the output depends on it. Use connections the person can authorize; do not imply access to private sources from the category selection.

## Return to the shared flow

Summarize the question, scope, evidence sources, output, depth and any cadence. Retain the fitting template identity or custom brief. Return to `agentrun-create` to select a supported model, harness, compute and exact tools and, only on a supported hosted server, review their relevant offers.
