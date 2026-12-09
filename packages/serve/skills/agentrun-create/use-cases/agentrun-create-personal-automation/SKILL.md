---
name: agentrun-create-personal-automation
description: Guide the creation of an AgentRun agent for personal briefings, repeated reports or another recurring personal workflow. Use for the personal automation onboarding option.
metadata:
  version: "1.1.1"
---

# Create a personal automation agent

Use this skill with `agentrun-create` from the same verified release. Runner and coding agents follow these same questions through their host's structured question tool. The shared skill owns configuration review, confirmation, creation and hosted-only claims; load it first if it is not already present. Keep both skills pinned for the task. Read the actual server's templates and capabilities; the examples below are candidates only when supported there. On local and self-hosted servers, skip offers and claims entirely. If no listed template fits, guide a supported custom agent without requiring hosted services.

On a supported hosted server, use the shared workflow's live-credit presentation before asking for a choice: include relevant current partner amounts in each supported option's description. Lead with the agent's result. Apply the same rule to a custom idea once its actual configuration is known; never attach every category offer to it. Reuse a known choice and show its relevant offers before the next unanswered question. This promotion does not confirm a plan or claim credits.

## Choose the routine

Personal automation is already selected. Read the person's routine and the available template catalog. If its purpose is open, offer two relevant supported examples and a custom answer:

- **Personal briefing:** assemble updates around chosen interests; use `narrated-snippet` for audio or `news-show` for a short news video when those examples fit the requested output.
- **Repeated report:** summarize a public CSV with `csv-analyst` when the person has a direct public HTTPS CSV URL. Private files need a separately supported custom input workflow; do not ask the person to publish private information to use this example.
- **My own agent:** describe another routine, such as preparing inbox summaries, organizing information or drafting a recurring update.

Describe custom workflows as custom. An inbox or calendar routine requires its own supported connection and tools; it is not a capability of the news or CSV template merely because both belong to this category.

## Shape the agent

Use structured choices and a free-text answer for details still missing:

1. **Input:** chosen public sources, files they supply, or an authorized connected app. For interests, ask for the actual topics; do not infer a profile.
2. **Result:** a private summary, a prepared draft or artifact, or another concrete outcome. Ask about the destination only if it has not been supplied.
3. **Timing:** on demand, a requested recurring time, or a supported event. For recurrence, resolve the user's timezone and meaningful timing constraints. For an event, establish the actual trigger and setup needed. Record the intended schedule without enabling it during planning.
4. **Action boundary:** read and summarize, prepare changes for review, or perform explicitly chosen actions within defined limits. Identify what should happen when the input is missing or the task needs a decision.

Reuse existing answers instead of repeating a schedule or permissions questionnaire. Preparing an email or calendar suggestion does not imply sending it or changing an event. Keep the requested scope in the plan and use the platform's connection and authorization controls for any action-taking workflow.

## Return to the shared flow

Summarize the input, routine, result, destination, timing/timezone, action boundary and missing-input behavior. Retain a suitable template identity or the custom brief. Return to `agentrun-create` for the exact configuration, with offers only on a supported hosted server. Agent creation, activating recurrence and the first run remain distinct choices.
